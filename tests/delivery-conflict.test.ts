// 冲突分诊的失败模式：把双方都往同一清单追加条目的「伪冲突」误判成真冲突而退回给人，
// 或者反过来——把真正的语义冲突（双方改了同一行的不同内容、或一方删了另一方依赖的东西）
// 误当成追加冲突自动取并集，悄悄合出一个谁都没要的结果。分诊只认「纯追加」：相对共同祖先
// 双方都只增不删、且增的是同一类列表项时才算伪冲突；其余一律交给人。
import assert from "node:assert/strict";
import { test } from "node:test";
import { triageConflict } from "../plugins/delivery/conflict.ts";

// 一个 TESTS 清单文件的三方内容（base 是共同祖先，our 是 main，theirs 是 PR 分支）。
const testsFile = (names: string[]) =>
  `#!/usr/bin/env bash\nset -e\nTESTS="${names.join(" ")}"\nfor t in $TESTS; do echo "$t"; done\n`;

test("双方都往 TESTS 清单追加条目时判为伪冲突，并集是双方新增的和", () => {
  const base = testsFile(["test-a", "test-b"]);
  const our = testsFile(["test-a", "test-b", "test-c"]); // main 加了 c
  const theirs = testsFile(["test-a", "test-b", "test-d"]); // PR 加了 d
  const result = triageConflict("scripts/run-tests.sh", base, our, theirs);
  assert.ok(result, "应判定为可自动处理");
  assert.equal(result!.kind, "append");
  // 并集 = our 为基准 + theirs 新增的 d
  assert.match(result!.merged, /TESTS="test-a test-b test-c test-d"/);
});

test("一方相对祖先只增不删、另一方也一样，且增项不重叠时才算纯追加", () => {
  const base = testsFile(["x"]);
  const our = testsFile(["x", "y"]);
  const theirs = testsFile(["x", "z"]);
  const result = triageConflict("f", base, our, theirs);
  assert.equal(result?.kind, "append");
  assert.match(result!.merged, /TESTS="x y z"/);
});

test("一方删掉了祖先里的条目时是真冲突，不自动处理", () => {
  const base = testsFile(["a", "b", "c"]);
  const our = testsFile(["a", "b", "c", "d"]); // main 加了 d
  const theirs = testsFile(["a", "c"]); // PR 删了 b
  const result = triageConflict("f", base, our, theirs);
  assert.equal(result, null, "删条目不是追加，应退回给人");
});

test("双方在清单的同一位置插入了不同条目、无法用「只增」判定时是真冲突", () => {
  // our 在头部加，theirs 在尾部加——结构上不是同一追加动作，保守退回
  const base = 'TESTS="a b"\n';
  const our = 'TESTS="new-a a b"\n';
  const theirs = 'TESTS="a b new-b"\n';
  const result = triageConflict("f", base, our, theirs);
  // 头部插入 vs 尾部插入： our 相对 base 是在前面加，theirs 在后面加，
  // 若实现按「集合追加」判定会误判，这里要求识别出插入位置不同 → 真冲突
  assert.equal(result, null, "插入位置不同应保守退回");
});

test("冲突文件不是清单格式（没有可解析的列表）时退回给人", () => {
  const base = "function foo() {\n  return 1;\n}\n";
  const our = "function foo() {\n  return 2;\n}\n";
  const theirs = "function foo() {\n  return 3;\n}\n";
  const result = triageConflict("src/x.ts", base, our, theirs);
  assert.equal(result, null, "非清单文件不自动处理");
});

test("并集结果里双方新增项都在，且顺序稳定（our 在前、theirs 新增按出现序在后）", () => {
  const base = testsFile(["t1"]);
  const our = testsFile(["t1", "t2", "t3"]);
  const theirs = testsFile(["t1", "t4", "t2"]); // theirs 加了 t4，也保留了 t2
  const result = triageConflict("f", base, our, theirs);
  assert.equal(result?.kind, "append");
  const list = /TESTS="([^"]*)"/.exec(result!.merged)![1].split(" ");
  assert.deepEqual(list, ["t1", "t2", "t3", "t4"], "t4 是 theirs 独有的新增，应排在 our 之后");
});

test("README 这类散文文件的「冲突」不是清单追加，退回给人", () => {
  const base = "跑的 26 个测试。\n";
  const our = "跑的 27 个测试，含 test-cli。\n";
  const theirs = "跑的 27 个测试。\n";
  const result = triageConflict("README.md", base, our, theirs);
  assert.equal(result, null, "散文改动不自动处理");
});

// ── 裸仓库分诊（triageInBare）：用假的 git 函数模拟裸仓库，验证逐文件分诊与全伪冲突判定 ──

import { triageInBare, type ConflictFileTriage } from "../plugins/delivery/conflict.ts";

// 假裸仓库：给定 blob sha → 内容；merge-tree 输出按真实格式拼。
function fakeBare(files: Record<string, { base: string; our: string; theirs: string }>, conflictedPaths: string[]) {
  const blobs = new Map<string, string>();
  const meta: { path: string; base: string; our: string; their: string }[] = [];
  let shaCounter = 0;
  const blobOf = (content: string) => {
    // 用真实格式的 hex sha（merge-tree 解析要求 [0-9a-f]{7,40}）。
    const sha = (0xabcdef0 + ++shaCounter).toString(16).padStart(7, "0");
    blobs.set(sha, content);
    return sha;
  };
  for (const [path, trio] of Object.entries(files)) {
    meta.push({
      path,
      base: blobOf(trio.base),
      our: blobOf(trio.our),
      their: blobOf(trio.theirs),
    });
  }
  // merge-tree 输出：冲突文件用「changed in both」块，其余不输出（简化：只输出冲突的）。
  const treeLines: string[] = [];
  for (const m of meta) {
    if (!conflictedPaths.includes(m.path)) continue;
    treeLines.push("changed in both");
    treeLines.push(`  base   100644 ${m.base} ${m.path}`);
    treeLines.push(`  our    100644 ${m.our} ${m.path}`);
    treeLines.push(`  their  100644 ${m.their} ${m.path}`);
    treeLines.push("@@ -1,1 +1,1 @@");
    treeLines.push("+<<<<<<< .our");
    treeLines.push("+======= ");
    treeLines.push("+>>>>>>> .their");
  }
  const git = (root: string, ...args: string[]) => {
    if (args[0] === "merge-base") return "basecommit";
    if (args[0] === "merge-tree") return treeLines.join("\n");
    if (args[0] === "cat-file" && args[1] === "-p") {
      const content = blobs.get(args[2]);
      if (content === undefined) throw new Error("blob not found");
      return content;
    }
    throw new Error("unexpected git call: " + args.join(" "));
  };
  return { git, bare: "/fake/bare" };
}

test("裸仓库分诊：全是清单伪冲突时 allAppend=true，附每个文件的并集", () => {
  const { git, bare } = fakeBare(
    {
      "scripts/run-tests.sh": {
        base: 'TESTS="a b"\n',
        our: 'TESTS="a b c"\n',
        theirs: 'TESTS="a b d"\n',
      },
      ".github/workflows/check.yml": {
        base: 'TESTS="a b"\n',
        our: 'TESTS="a b c"\n',
        theirs: 'TESTS="a b d"\n',
      },
    },
    ["scripts/run-tests.sh", ".github/workflows/check.yml"],
  );
  const result = triageInBare(git, bare, "mainsha", "headsha");
  assert.ok(result);
  assert.equal(result!.allAppend, true);
  assert.equal(result!.files.length, 2);
  assert.match((result!.files[0] as any).merged, /TESTS="a b c d"/);
});

test("裸仓库分诊：有一个真冲突（散文）时 allAppend=false，真冲突文件标记为 real", () => {
  const { git, bare } = fakeBare(
    {
      "scripts/run-tests.sh": { base: 'TESTS="a"\n', our: 'TESTS="a b"\n', theirs: 'TESTS="a c"\n' },
      "README.md": { base: "26 个测试。\n", our: "27 个测试，含 cli。\n", theirs: "27 个测试。\n" },
    },
    ["scripts/run-tests.sh", "README.md"],
  );
  const result = triageInBare(git, bare, "mainsha", "headsha");
  assert.ok(result);
  assert.equal(result!.allAppend, false);
  const kinds = result!.files.map((f: ConflictFileTriage) => f.kind);
  assert.deepEqual(kinds.sort(), ["append", "real"]);
});

test("裸仓库分诊：算不出共同祖先时返回 null（交给人）", () => {
  const git = (_root: string, ...args: string[]) => {
    if (args[0] === "merge-base") throw new Error("no merge base");
    throw new Error("unexpected");
  };
  const result = triageInBare(git, "/fake", "mainsha", "headsha");
  assert.equal(result, null);
});
