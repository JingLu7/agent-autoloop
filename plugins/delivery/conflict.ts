// 交付冲突分诊：PR 与 main 冲突时，先判断是不是「双方都往同一清单追加条目」的伪冲突。
// 是的话算出并集内容，交给调用方附在退回说明里（或派开发轮照答案改 head 分支）；
// 不是的话返回 null，调用方照旧退回给人。
//
// 只认「纯追加」，且保守：
//   - 冲突文件里必须有一处单行列表变量（形如 NAME="a b c"），这是清单类文件的典型形态；
//   - 双方相对共同祖先都「只增不删」（集合包含），且新增项追加在同一列表的同一侧；
//   - 任何一条不满足就返回 null——把真冲突误当伪冲突自动合并，比退回给人糟得多。
//
// 这里不碰 git、不碰网络：纯函数，输入三方文件内容，输出并集或 null。调用方负责
// 从裸仓库取出三方内容（base/main/head），以及把并集写回 head 分支。

export type ConflictTriage = { kind: "append"; path: string; merged: string; added: string[] } | null;

// 单行列表变量：NAME="item item ..."（值在一行内，空格分隔）。只认这一种形态——
// 多行列表、数组字面量、散文都不自动处理，宁可退回给人。
const LIST_VAR = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)="([^"]*)"(\s*)$/;

function parseList(text: string): { line: string; indent: string; name: string; items: string[]; tail: string } | null {
  for (const line of text.split("\n")) {
    const m = LIST_VAR.exec(line);
    if (!m) continue;
    const items = m[3].trim() === "" ? [] : m[3].trim().split(/\s+/);
    return { line, indent: m[1], name: m[2], items, tail: m[4] };
  }
  return null;
}

/**
 * 判断一个冲突文件是不是「双方纯追加到同一清单」的伪冲突。
 * @param path 冲突文件路径（仅用于返回，便于调用方记录）
 * @param base 共同祖先版本的文件内容
 * @param our  main 版本的文件内容
 * @param theirs PR 分支版本的文件内容
 * @returns 伪冲突时返回并集结果；否则 null（交给人）
 */
export function triageConflict(path: string, base: string, our: string, theirs: string): ConflictTriage {
  const baseList = parseList(base);
  const ourList = parseList(our);
  const theirsList = parseList(theirs);
  // 三方都得是同一变量名的单行清单，否则不认。
  if (!baseList || !ourList || !theirsList) return null;
  if (baseList.name !== ourList.name || baseList.name !== theirsList.name) return null;
  // 变量在文件里的位置（第几个列表变量）要一致，避免「一方的 A 清单撞另一方的 B 清单」。
  const varIndex = (text: string, name: string) => {
    let seen = 0;
    for (const line of text.split("\n")) {
      const m = LIST_VAR.exec(line);
      if (!m) continue;
      if (m[2] === name) return seen;
      seen++;
    }
    return -1;
  };
  if (varIndex(base, baseList.name) !== varIndex(our, ourList.name)) return null;
  if (varIndex(base, baseList.name) !== varIndex(theirs, theirsList.name)) return null;

  const baseSet = new Set(baseList.items);
  const ourSet = new Set(ourList.items);
  const theirsSet = new Set(theirsList.items);

  // 纯追加：双方都包含祖先的全部条目（只增不删）。
  for (const item of baseList.items) {
    if (!ourSet.has(item) || !theirsSet.has(item)) return null;
  }
  // 新增项必须是「追加到同一侧」：our 的新增和 theirs 的新增都出现在祖先条目之后
  // （即都是尾部追加），或都在之前（头部追加）。一前一后说明插入位置不同，保守退回。
  const ourAdded = ourList.items.filter((i) => !baseSet.has(i));
  const theirsAdded = theirsList.items.filter((i) => !baseSet.has(i));
  if (ourAdded.length === 0 && theirsAdded.length === 0) return null; // 没新增，不构成追加冲突

  const sideOf = (items: string[], added: string[]): "head" | "tail" | "mixed" => {
    // 祖先第一个条目在 items 里的位置；新增项若全在它之前=头部，全在它之后=尾部。
    const firstBase = items.findIndex((i) => baseSet.has(i));
    if (firstBase === -1) return "mixed";
    const positions = added.map((i) => items.indexOf(i));
    if (positions.every((p) => p < firstBase)) return "head";
    if (positions.every((p) => p > firstBase)) return "tail";
    return "mixed";
  };
  const ourSide = sideOf(ourList.items, ourAdded);
  const theirsSide = sideOf(theirsList.items, theirsAdded);
  if (ourSide === "mixed" || theirsSide === "mixed") return null;
  if (ourSide !== theirsSide) return null; // 一前一后，插入位置不同

  // 并集：以 our 为基准（保留 main 的顺序），把 theirs 独有的新增按出现序接在同侧末尾。
  // 尾部追加：our 顺序 + theirs 独有新增；头部追加：theirs 独有新增 + our 顺序。
  const mergedItems =
    ourSide === "tail"
      ? [...ourList.items, ...theirsAdded.filter((i) => !ourSet.has(i))]
      : [...theirsAdded.filter((i) => !ourSet.has(i)), ...ourList.items];

  const mergedLine = `${ourList.indent}${ourList.name}="${mergedItems.join(" ")}"${ourList.tail}`;
  // 只替换那一行清单，文件其余部分原样保留（用 our 的文本，替换匹配到的那一行）。
  const mergedText = our.replace(ourList.line, mergedLine);
  // 安全校验：并集后不能有重复项（重复说明判定有误）。
  const finalSet = new Set(mergedItems);
  if (finalSet.size !== mergedItems.length) return null;
  return { kind: "append", path, merged: mergedText, added: theirsAdded.filter((i) => !ourSet.has(i)) };
}

// ── 裸仓库分诊：从已 fetch 的裸对象库取三方内容，逐冲突文件分诊 ──────────────────
// 调用方（github.ts 的 createIO）保证 main/head 已 fetch 进裸仓库。这里只读对象、
// 不写、不 checkout：merge-tree 算冲突文件，cat-file 取三方内容，triageConflict 判定。

export type ConflictFileTriage =
  { path: string; kind: "append"; merged: string; added: string[] } | { path: string; kind: "real" };

export type ConflictTriageResult =
  | { allAppend: true; files: Extract<ConflictFileTriage, { kind: "append" }>[] }
  | { allAppend: false; files: ConflictFileTriage[] }
  | null; // 算不出冲突（不该走到这）或没有任何可分诊的冲突文件

/**
 * 在裸仓库上分诊 main 与 head 的合并冲突。
 * @param git 跑 git 命令的函数（root, ...args），来自 project.ts
 * @param bare 裸仓库路径（已 fetch main 与 head）
 * @param main main 分支的 commit sha
 * @param head PR head 的 commit sha
 * @returns 全伪冲突时 allAppend=true 附每个文件的并集；有真冲突时 allAppend=false
 *          附每个文件的判定（真冲突的不带内容，调用方附 hunks 给人）；算不出时 null。
 */
export function triageInBare(
  git: (root: string, ...args: string[]) => string,
  bare: string,
  main: string,
  head: string,
): ConflictTriageResult {
  let base: string;
  try {
    base = git(bare, "merge-base", main, head);
  } catch {
    return null; // 算不出共同祖先（历史不相关等），交给人
  }
  // merge-tree 输出里「changed in both」块 = 冲突文件；解析出 base/our/their 的 blob sha。
  let output: string;
  try {
    output = git(bare, "merge-tree", base, main, head);
  } catch {
    return null;
  }
  const conflicts = parseConflictedFiles(output);
  if (conflicts.length === 0) return null; // 没有冲突文件（不该走到这，GitHub 说 dirty 但 merge-tree 说无冲突）

  const files: ConflictFileTriage[] = [];
  for (const c of conflicts) {
    let baseText: string, ourText: string, theirText: string;
    try {
      baseText = git(bare, "cat-file", "-p", c.base);
      ourText = git(bare, "cat-file", "-p", c.our);
      theirText = git(bare, "cat-file", "-p", c.their);
    } catch {
      files.push({ path: c.path, kind: "real" }); // 取不到内容，保守当真冲突
      continue;
    }
    const t = triageConflict(c.path, baseText, ourText, theirText);
    if (t && t.kind === "append") files.push({ path: c.path, kind: "append", merged: t.merged, added: t.added });
    else files.push({ path: c.path, kind: "real" });
  }
  const allAppend = files.every((f) => f.kind === "append");
  return allAppend
    ? { allAppend: true, files: files as Extract<ConflictFileTriage, { kind: "append" }>[] }
    : { allAppend: false, files };
}

// 解析 merge-tree 输出：「changed in both」块里的 base/our/their blob sha + 文件路径。
function parseConflictedFiles(output: string): { path: string; base: string; our: string; their: string }[] {
  const out: { path: string; base: string; our: string; their: string }[] = [];
  const lines = output.split("\n");
  let i = 0;
  const shaRe = /^  (base|our|their)\s+\d+\s+([0-9a-f]{7,40})\s+(\S+)$/;
  while (i < lines.length) {
    if (lines[i] === "changed in both") {
      const found: { base?: string; our?: string; their?: string; path?: string } = {};
      i++;
      while (i < lines.length && lines[i].startsWith("  ")) {
        const m = shaRe.exec(lines[i]);
        if (m) {
          found[m[1] as "base" | "our" | "their"] = m[2];
          found.path = m[3];
        }
        i++;
      }
      if (found.base && found.our && found.their && found.path)
        out.push({ path: found.path, base: found.base, our: found.our, their: found.their });
      continue;
    }
    i++;
  }
  return out;
}
