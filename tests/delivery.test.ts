// Failure modes: a change handed over again on the same commit after a flaky check is returned at once on the old
// failure, or its check is re-run over and over; a project whose main no longer asks for an up-to-date branch still syncs and checks again each time
// main moves, so changes handed over together merge one check apart; missing labels/forks dispatch; draft or skipped checks authorize merging; a push
// during review or main advancing after checks gets an unreviewed attestation; a dropped merge is repeated; auto-merge
// survives a refusal; health hides a failed/unfinished Ship; a later release changes an already completed handoff;
// a successful label deletion with a lost response turns a completed deployment into a false failure;
// switching to review-only while checks run still merges the PR; a PR behind main ends the run after requesting a
// sync and waits out the hub's growing retry delay while main keeps moving; commits GitHub synced beyond the main that was
// read are reviewed as the branch's own; a delivery withdrawn while main moves on still syncs and reviews again; settings read
// before main moved decide what a round against the newer main does, so a health check added there is skipped; another event
// on a commit with findings reviews it again, and a review that misses them this time merges it; findings leave an earlier
// attestation of the commit standing; a merged PR without the label is followed and written to, so a later failed release turns
// a completed delivery into a failure; a PR someone merged during review doesn't have its release
// followed; right after ready the newest run is still a draft one and stands for the full check; a matrix job never
// matches the required name, so a passed check waits forever; a PR retargeted during checks is merged into the other branch; a
// delivery withdrawn during checks leaves its status pending for good; a status write failing right after findings closes the
// commit to further reviews with nobody told what they found; labels that only partly come off leave a merged PR stuck as failed
// with no marker for the retry to go by, or leave a review-only PR looking like a full delivery that the retry then merges;
// a change merged without a review, by its agent's exemption, is attested as reviewed, or passes as reviewed when a review
// is asked for while it waits for its check; an out-of-date project toolkit is allowed to merge, an enabled auto-merge
// survives a failed recheck of that toolkit; waiting for approval holds the merge lock, or re-enabling auto-merge skips it;
// a lost auto-merge response triggers a second mutation; a lost branch-update
// response ignores the already-synchronized head instead of continuing the same handoff; an accepted check with no jobs
// waits through five half-hour retries, or is restarted repeatedly, and a draft or manual run then authorizes merging;
// a missing ready run or required job never triggers recovery, or recovery reuses the first ready time and refuses too soon;
// a finished check whose required job was skipped or never existed is waited on for good as though it were still running.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deliver,
  fullCheck,
  waitLive,
  disableAuto,
  ChecksStillRunning,
  DeliveryRefusal,
  type DeliveryIO,
} from "../plugins/delivery/delivery.ts";
import { settings } from "../plugins/delivery/project.ts";
const config = settings({
  repo: "example/app",
  internal: ["docs/**/*.md"],
  review: { points: "AGENTS.md", status: "my-review" },
  health: {
    url: "https://example.invalid/health",
    field: "commit",
    pattern: "(?P<sha>[0-9a-f]{40})",
    require: { ok: true },
  },
});
const pr = () => ({
  number: 1,
  state: "open",
  draft: false,
  merged_at: null,
  merge_commit_sha: null,
  auto_merge: null,
  labels: [{ name: "deliver" }],
  head: { sha: "head", ref: "branch", repo: { full_name: "example/app" } },
  base: { ref: "main" },
  user: { login: "owner" },
});
const run = (id = 1, head_sha = "merged", status = "completed", conclusion: string | null = "success") => ({
  id,
  head_sha,
  event: "push",
  status,
  conclusion,
  html_url: `https://example.invalid/${id}`,
});
function fixture() {
  const state: any = {
    pr: pr(),
    main: "main",
    reviewed: 0,
    merges: 0,
    statuses: [] as any[],
    writes: [] as string[],
    checks: 0,
  };
  const io: DeliveryIO = {
    async api(path, body, method) {
      if (body || method) {
        state.writes.push(path);
        if (path.startsWith("statuses/")) {
          state.statuses.push({ path, ...body });
          return {};
        }
      }
      const combined = /^commits\/(.+)\/status/.exec(path);
      if (combined)
        return { statuses: state.statuses.filter((s: any) => s.path === `statuses/${combined[1]}`).reverse() };
      if (path === "pulls/1") return structuredClone(state.pr);
      if (path === "git/ref/heads/main") return { object: { sha: state.main } };
      if (path.startsWith("contents/ops/delivery.json"))
        return { content: Buffer.from(JSON.stringify(config)).toString("base64") };
      if (path.startsWith("actions/workflows/check.yml")) {
        state.checks++;
        return { workflow_runs: [{ ...run(1, "head"), event: "pull_request" }] };
      }
      if (path.startsWith("actions/runs/1/jobs"))
        return { jobs: [{ name: "check", conclusion: "success", status: "completed" }] };
      if (path.startsWith("actions/workflows/ship.yml")) return { workflow_runs: [run()] };
      if (path === "pulls/1/ready") {
        state.pr.draft = false;
        return {};
      }
      if (path.startsWith("issues/1/labels/")) return {};
      throw new Error(`unexpected ${path}`);
    },
    async review() {
      state.reviewed++;
      return [];
    },
    async merge() {
      state.merges++;
      state.pr.merged_at = "now";
      state.pr.merge_commit_sha = "merged";
    },
    async disableAuto() {
      state.pr.auto_merge = null;
    },
    async contains(a, b) {
      return a === b || (a === "main" && b === "head");
    },
    async releaseRequired() {
      return true;
    },
    async live() {
      return { sha: "merged", release: "merged" };
    },
    async wait() {
      throw new Error("still waiting");
    },
  };
  return { io, state };
}
test("review, full check, exact-head attestation, merge, Ship and health all finish", async () => {
  const { io, state } = fixture();
  const result = await deliver("example/app", 1, io);
  assert.equal(result.merged, "merged");
  assert.equal(state.reviewed, 1);
  assert.equal(state.merges, 1);
  assert.ok(
    state.statuses.some((s: any) => s.path === "statuses/head" && s.context === "my-review" && s.state === "success"),
  );
  assert.ok(state.statuses.some((s: any) => s.context === "delivery" && s.state === "success"));
});
test("a change exempt from review merges with an attestation that says so", async () => {
  const { io, state } = fixture();
  io.review = async () => ({ exempt: "codex" });
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  const attested = state.statuses.find((s: any) => s.context === "my-review");
  assert.equal(attested.state, "success");
  assert.match(attested.description, /codex.*免审/);
});
test("a change exempt by an empty review plan is not attested as reviewed", async () => {
  const { io, state } = fixture();
  io.review = async () => ({ exempt: null });
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  const attested = state.statuses.find((s: any) => s.context === "my-review");
  assert.equal(attested.state, "success");
  assert.match(attested.description, /按策略免审/);
  assert.doesNotMatch(attested.description, /审查通过/);
});
test("review-only asked for while a change exempt by an empty review plan is reviewed gets it reviewed", async () => {
  const { io, state } = fixture();
  const asked: boolean[] = [];
  io.review = async (pr) => {
    asked.push(pr.labels.some((label: any) => label.name === "deliver-review"));
    if (asked.length === 1) state.pr.labels = [{ name: "deliver" }, { name: "deliver-review" }];
    return asked.at(-1) ? [] : { exempt: null };
  };
  assert.equal((await deliver("example/app", 1, io)).reviewOnly, true);
  assert.deepEqual(asked, [false, true]);
  assert.equal(state.merges, 0);
});
test("a missing label or closed PR launches nothing; forks are refused", async () => {
  for (const change of [{ labels: [] }, { state: "closed" }]) {
    const { io, state } = fixture();
    Object.assign(state.pr, change);
    await deliver("example/app", 1, io);
    assert.equal(state.reviewed, 0);
    assert.equal(state.merges, 0);
  }
  const { io, state } = fixture();
  state.pr.head.repo.full_name = "fork/app";
  await assert.rejects(() => deliver("example/app", 1, io), /本仓库/);
  assert.equal(state.reviewed, 0);
});
test("a PR pushed during review gets no attestation and is never merged", async () => {
  const { io, state } = fixture();
  io.review = async () => {
    state.pr.head.sha = "someone-else";
    return [];
  };
  await assert.rejects(() => deliver("example/app", 1, io), /提交/);
  assert.equal(state.merges, 0);
  assert.ok(!state.statuses.some((s: any) => s.context === "my-review"));
});
function syncing(io: DeliveryIO, state: any) {
  const api = io.api;
  const parents = new Map<string, string>();
  io.contains = async (a, b) => {
    for (let commit: string | undefined = b; commit; commit = parents.get(commit)) {
      if (commit === a || commit === `synced-${a}` || (a === "main" && commit === "head")) return true;
    }
    return false;
  };
  io.api = async (path, body, method) => {
    if (path === "pulls/1/update-branch") {
      state.writes.push(path);
      parents.set(`synced-${state.main}`, state.pr.head.sha);
      state.pr.head.sha = `synced-${state.main}`;
      return {};
    }
    if (path.startsWith("actions/workflows/check.yml"))
      return { workflow_runs: [{ ...run(1, state.pr.head.sha), event: "pull_request" }] };
    return api(path, body, method);
  };
}
test("a branch-update response lost after acceptance is read back and the new head is reviewed", async () => {
  const { io, state } = fixture();
  syncing(io, state);
  state.pr.head.sha = "behind";
  const api = io.api;
  io.api = async (path, body, method) => {
    const result = await api(path, body, method);
    if (path === "pulls/1/update-branch") throw new Error("connection lost");
    return result;
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(state.reviewed, 1);
  assert.deepEqual(
    state.writes.filter((path: string) => path.endsWith("/update-branch")),
    ["pulls/1/update-branch"],
  );
  assert.equal(latest(state, "my-review").path, "statuses/synced-main");
});
test("main advancing after review syncs in the same run and attests only the re-reviewed head", async () => {
  const { io, state } = fixture();
  syncing(io, state);
  io.review = async () => {
    if (++state.reviewed === 1) state.main = "new-main";
    return [];
  };
  const result = await deliver("example/app", 1, io);
  assert.equal(result.merged, "merged");
  assert.equal(state.reviewed, 2);
  assert.equal(state.merges, 1);
  assert.deepEqual(
    state.statuses.filter((s: any) => s.context === "my-review").map((s: any) => s.path),
    ["statuses/synced-new-main"],
  );
});
test("main that keeps advancing stops after three rounds without merging", async () => {
  const { io, state } = fixture();
  syncing(io, state);
  io.review = async () => {
    state.main = `main-${++state.reviewed}`;
    return [];
  };
  await assert.rejects(() => deliver("example/app", 1, io), /main/);
  assert.equal(state.reviewed, 3);
  assert.equal(state.merges, 0);
  assert.ok(!state.statuses.some((s: any) => s.context === "my-review"));
});
test("the review leaves out what GitHub synced beyond the main it was asked for", async () => {
  const { io, state } = fixture();
  syncing(io, state);
  const { api, contains } = io;
  // main moves on before GitHub applies the update, so the new head holds a main newer than the one read first.
  io.api = async (path, body, method) => {
    if (path === "pulls/1/update-branch") state.main = "newer";
    return api(path, body, method);
  };
  io.contains = async (a, b) => (a === "main" && b === "synced-newer") || contains(a, b);
  const bases: string[] = [];
  io.review = async (_pr, _config, base) => {
    bases.push(base);
    return [];
  };
  state.pr.head.sha = "behind";
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.deepEqual(bases, ["newer"]);
});
test("each round follows the settings of the main it reviews against", async () => {
  const { io, state } = fixture();
  syncing(io, state);
  const { api } = io;
  io.api = async (path, body, method) => {
    if (path === "contents/ops/delivery.json?ref=new-main") {
      const changed = { ...config, review: { ...config.review, status: "newer-review" } };
      return { content: Buffer.from(JSON.stringify(changed)).toString("base64") };
    }
    return api(path, body, method);
  };
  io.review = async () => {
    if (++state.reviewed === 1) state.main = "new-main";
    return [];
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.deepEqual(
    state.statuses.filter((s: any) => s.context !== "delivery").map((s: any) => s.context),
    ["newer-review"],
  );
});
test("a delivery withdrawn while main moves on stops without touching the branch again", async () => {
  const { io, state } = fixture();
  syncing(io, state);
  io.review = async () => {
    state.reviewed++;
    state.main = "new-main";
    state.pr.labels = [];
    return [];
  };
  assert.equal((await deliver("example/app", 1, io)).summary, "交付标记已撤回");
  assert.equal(state.reviewed, 1);
  assert.equal(state.merges, 0);
  assert.ok(!state.writes.includes("pulls/1/update-branch"));
});
test("a PR retargeted during checks is not merged", async () => {
  const { io, state } = fixture();
  const { api } = io;
  io.api = async (path, body, method) => {
    if (path.startsWith("actions/runs/1/jobs")) state.pr.base.ref = "release";
    return api(path, body, method);
  };
  await assert.rejects(() => deliver("example/app", 1, io), /main/);
  assert.equal(state.merges, 0);
  assert.ok(!state.statuses.some((s: any) => s.context === "my-review"));
});
test("a delivery withdrawn during checks does not leave its status pending", async () => {
  const { io, state } = fixture();
  const phases: string[] = [];
  io.report = (phase) => {
    phases.push(phase);
  };
  const { api } = io;
  io.api = async (path, body, method) => {
    if (path.startsWith("actions/runs/1/jobs")) state.pr.labels = [];
    return api(path, body, method);
  };
  assert.equal((await deliver("example/app", 1, io)).summary, "交付标记已撤回");
  assert.equal(state.merges, 0);
  const last = state.statuses.filter((s: any) => s.context === "delivery").at(-1);
  assert.equal(last.state, "success");
  assert.match(last.description, /撤回/);
  assert.match(last.description, /未合并/);
  assert.equal(phases.at(-1), "withdrawn");
  assert.ok(!state.statuses.some((s: any) => s.context === "my-review"));
});
test("findings and review-only mode stop before merge", async () => {
  const first = fixture();
  first.io.review = async () => [{ level: "high" as const, title: "数据会丢", how: "每次保存都会", text: "先修复" }];
  const result = await deliver("example/app", 1, first.io);
  assert.equal(result.findings?.length, 1);
  assert.equal(first.state.merges, 0);
  const second = fixture();
  second.state.pr.labels.push({ name: "deliver-review" });
  assert.equal((await deliver("example/app", 1, second.io)).reviewOnly, true);
  assert.equal(second.state.merges, 0);
});
const latest = (state: any, context: string) => state.statuses.filter((s: any) => s.context === context).at(-1);
const problem = [{ level: "high" as const, title: "数据会丢", how: "每次保存都会", text: "先修复" }];
test("another event on a commit with findings ends the run: no second review, no new status", async () => {
  const { io, state } = fixture();
  io.review = async () => {
    state.reviewed++;
    return problem;
  };
  await deliver("example/app", 1, io);
  const written = state.statuses.length;
  io.review = async () => {
    state.reviewed++;
    return [];
  };
  const again = await deliver("example/app", 1, io);
  assert.equal(state.reviewed, 1);
  assert.equal(state.merges, 0);
  assert.equal(again.findings, undefined);
  assert.equal(state.statuses.length, written);
  assert.equal(latest(state, "delivery").state, "failure");
});
test("a new commit after findings is reviewed and delivered", async () => {
  const { io, state } = fixture();
  io.review = async () => problem;
  await deliver("example/app", 1, io);
  const { api } = io;
  io.api = async (path, body, method) =>
    path.startsWith("actions/workflows/check.yml")
      ? { workflow_runs: [{ ...run(1, "fixed"), event: "pull_request" }] }
      : api(path, body, method);
  io.contains = async () => true;
  io.review = async () => {
    state.reviewed++;
    return [];
  };
  state.pr.head.sha = "fixed";
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(state.reviewed, 1);
});
test("only findings stop the run: another failure on the commit does not", async () => {
  const { io, state } = fixture();
  state.statuses.push({
    path: "statuses/head",
    context: "delivery",
    state: "failure",
    description: "完整检查没有通过",
  });
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(state.reviewed, 1);
});
test("a commit with findings that someone merged by hand still goes on to Ship", async () => {
  const { io, state } = fixture();
  io.review = async () => {
    state.reviewed++;
    return problem;
  };
  await deliver("example/app", 1, io);
  Object.assign(state.pr, { state: "closed", merged_at: "other", merge_commit_sha: "merged" });
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(state.reviewed, 1);
  assert.equal(latest(state, "delivery").state, "success");
});
test("a status write failing on findings leaves the commit open to a review that reports them", async () => {
  for (const context of ["delivery", "my-review"]) {
    const { io, state } = fixture();
    io.review = async () => problem;
    const { api } = io;
    let failing = true;
    io.api = async (path, body, method) => {
      if (failing && body?.context === context && body.state === "failure") {
        failing = false;
        throw new Error("HTTP 502");
      }
      return api(path, body, method);
    };
    await assert.rejects(() => deliver("example/app", 1, io), /HTTP 502/);
    assert.deepEqual((await deliver("example/app", 1, io)).findings, problem);
    assert.equal(latest(state, "my-review").state, "failure");
    assert.equal(state.merges, 0);
  }
});
test("findings name the commit they were found on", async () => {
  const { io, state } = fixture();
  syncing(io, state);
  state.pr.head.sha = "behind";
  io.review = async () => problem;
  assert.equal((await deliver("example/app", 1, io)).head, "synced-main");
});
test("findings replace an earlier attestation of the same commit", async () => {
  const { io, state } = fixture();
  state.statuses.push({ path: "statuses/head", context: "my-review", state: "success", description: "通过" });
  io.review = async () => problem;
  await deliver("example/app", 1, io);
  assert.equal(latest(state, "my-review").state, "failure");
  assert.equal(latest(state, "delivery").state, "failure");
  assert.equal(state.merges, 0);
});
test("review-only added during checks stops before the merge attestation", async () => {
  const { io, state } = fixture();
  const api = io.api;
  io.api = async (...args) => {
    if (args[0].startsWith("actions/workflows/check.yml")) state.pr.labels.push({ name: "deliver-review" });
    return api(...args);
  };
  assert.equal((await deliver("example/app", 1, io)).reviewOnly, true);
  assert.equal(state.merges, 0);
  assert.ok(!state.statuses.some((s: any) => s.context === "my-review"));
});
test("review-only added while an exempt change waits for its check gets it reviewed, not called reviewed", async () => {
  const { io, state } = fixture();
  const api = io.api;
  io.api = async (...args) => {
    if (args[0].startsWith("actions/workflows/check.yml"))
      state.pr.labels = [{ name: "deliver" }, { name: "deliver-review" }];
    return api(...args);
  };
  const asked: boolean[] = [];
  io.review = async (pr) => {
    asked.push(pr.labels.some((label: any) => label.name === "deliver-review"));
    return asked.at(-1) ? [] : { exempt: "codex" };
  };
  assert.equal((await deliver("example/app", 1, io)).reviewOnly, true);
  assert.deepEqual(asked, [false, true]);
  assert.equal(state.merges, 0);
});

test("a merge response lost after acceptance is read back, never repeated", async () => {
  const { io, state } = fixture();
  const merge = io.merge;
  io.merge = async (...args) => {
    await merge(...args);
    throw new Error("connection lost");
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(state.merges, 1);
});
test("auto-merge uses the checked head and reads back a lost response before retrying", async () => {
  const { io, state } = fixture();
  const requested: string[] = [];
  io.enableAuto = async (requestedPR) => {
    requested.push(requestedPR.head.sha);
    state.pr.auto_merge = {};
    throw new Error("connection lost");
  };
  io.wait = async () => {
    state.pr.merged_at = "now";
    state.pr.merge_commit_sha = "merged";
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.deepEqual(requested, ["head"]);
  assert.equal(state.merges, 0);
});
test("each auto-merge request takes the repository lock and leaves approval waits outside it", async () => {
  const { io, state } = fixture();
  let locked = false;
  let locks = 0;
  io.withMergeLock = async (fn) => {
    locked = true;
    // On the third attempt another client enables auto-merge while this one is acquiring the lock.
    if (++locks === 3) state.pr.auto_merge = {};
    try {
      return await fn();
    } finally {
      locked = false;
    }
  };
  let requests = 0;
  io.enableAuto = async () => {
    assert.ok(locked, "auto-merge requested outside the repository lock");
    requests++;
    state.pr.auto_merge = {};
  };
  let waits = 0;
  io.wait = async () => {
    assert.ok(!locked, "approval wait inside the repository lock");
    assert.ok(state.pr.auto_merge);
    if (++waits < 3) state.pr.auto_merge = null;
    else Object.assign(state.pr, { merged_at: "now", merge_commit_sha: "merged" });
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(locks, 3);
  assert.equal(requests, 2);
});
test("a toolkit falling behind while auto-merge waits is refused with auto-merge off", async () => {
  const { io, state } = fixture();
  io.enableAuto = async () => {
    state.pr.auto_merge = {};
  };
  io.verifyTools = async () => (state.pr.auto_merge ? "交付工具不是最新版" : null);
  io.wait = async () => {};
  await assert.rejects(() => deliver("example/app", 1, io), /不是最新版/);
  assert.equal(state.pr.auto_merge, null);
  assert.equal(state.merges, 0);
});
test("a release without deployable changes reports both its merge and successful Ship", async () => {
  const { io, state } = fixture();
  const reported: any[] = [];
  io.report = (phase, head, metadata) => {
    reported.push({ phase, head, ...metadata });
  };
  io.live = async () => ({ sha: "live-before", release: "live-before" });
  io.releaseRequired = async () => false;
  assert.match((await deliver("example/app", 1, io)).summary, /无需发布/);
  assert.deepEqual(reported.at(-1), { phase: "docs_only", head: "head", merge: "merged", ship: 1 });
  assert.equal(latest(state, "delivery").state, "success");
});
test("label removal reads back a lost response and does not report a false delivery failure", async () => {
  const { io, state } = fixture();
  const api = io.api;
  io.api = async (...args) => {
    if (args[0] === "issues/1/labels/deliver") {
      state.pr.labels = [];
      throw new Error("Label does not exist (HTTP 404)");
    }
    return api(...args);
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(state.merges, 1);
  const second = fixture();
  const before = second.io.api;
  second.io.api = async (...args) => {
    if (args[0] === "issues/1/labels/deliver") throw new Error("permission denied");
    return before(...args);
  };
  await assert.rejects(() => deliver("example/app", 1, second.io), /permission denied/);
});
/** Labels really come off here, except that one of them fails the first time. */
function labelFailsOnce(io: DeliveryIO, state: any, failing: string) {
  const { api } = io;
  let failed = false;
  io.api = async (path, body, method) => {
    const label = /^issues\/1\/labels\/(.+)$/.exec(path)?.[1];
    if (!label) return api(path, body, method);
    if (label === failing && !failed) {
      failed = true;
      throw new Error("HTTP 502");
    }
    state.pr.labels = state.pr.labels.filter((item: any) => item.name !== label);
    return {};
  };
}
test("a merged PR whose labels only partly came off finishes on the retry", async () => {
  for (const failing of ["deliver-attended", "deliver-review", "deliver"]) {
    const { io, state } = fixture();
    state.pr.labels.push({ name: "deliver-attended" }, { name: "deliver-review" });
    Object.assign(state.pr, { state: "closed", merged_at: "before", merge_commit_sha: "merged" });
    labelFailsOnce(io, state, failing);
    await assert.rejects(() => deliver("example/app", 1, io), /HTTP 502/);
    assert.equal((await deliver("example/app", 1, io)).merged, "merged");
    assert.equal(latest(state, "delivery").state, "success");
    assert.deepEqual(state.pr.labels, []);
  }
});
test("a review-only PR whose labels only partly came off is never merged by the retry", async () => {
  for (const failing of ["deliver-attended", "deliver-review", "deliver"]) {
    const { io, state } = fixture();
    state.pr.labels.push({ name: "deliver-attended" }, { name: "deliver-review" });
    labelFailsOnce(io, state, failing);
    await assert.rejects(() => deliver("example/app", 1, io), /HTTP 502/);
    await deliver("example/app", 1, io);
    assert.equal(state.merges, 0);
    assert.ok(!state.statuses.some((s: any) => s.context === "my-review"));
  }
});
test("a different client merging during checks is followed without a second merge call", async () => {
  const { io, state } = fixture();
  const api = io.api;
  io.api = async (...args) => {
    if (args[0].startsWith("actions/runs/1/jobs")) {
      state.pr.merged_at = "other";
      state.pr.merge_commit_sha = "merged";
    }
    return api(...args);
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(state.merges, 0);
});
test("a PR merged during review goes on to Ship", async () => {
  for (const pushed of ["head", "pushed-then-merged"]) {
    const { io, state } = fixture();
    io.review = async () => {
      Object.assign(state.pr, { state: "closed", merged_at: "other", merge_commit_sha: "merged" });
      state.pr.head.sha = pushed;
      return problem;
    };
    const result = await deliver("example/app", 1, io);
    assert.equal(result.merged, "merged");
    assert.equal(state.merges, 0);
    assert.equal(latest(state, "delivery").state, "success");
    assert.ok(!state.statuses.some((s: any) => s.state === "failure"));
  }
});
test("a merged PR resumes directly at Ship without reviewing or merging again", async () => {
  const { io, state } = fixture();
  state.pr.merged_at = "before";
  state.pr.merge_commit_sha = "merged";
  state.pr.state = "closed";
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(state.reviewed, 0);
  assert.equal(state.merges, 0);
});
test("a merged PR without the label is left alone: no status, and no later release can fail it", async () => {
  const { io, state } = fixture();
  Object.assign(state.pr, { labels: [], state: "closed", merged_at: "before", merge_commit_sha: "merged" });
  const { api } = io;
  io.api = async (path, body, method) =>
    path.startsWith("actions/workflows/ship.yml")
      ? { workflow_runs: [run(1, "merged", "completed", "failure")] }
      : api(path, body, method);
  assert.equal((await deliver("example/app", 1, io)).summary, "没有待交付的标记");
  assert.deepEqual(state.writes, []);
  assert.deepEqual(state.statuses, []);
});
test("only the latest exact-head full workflow and successful required job count", async () => {
  for (const [workflow, job, want] of [
    [run(1, "head"), { name: "draft", conclusion: "success" }, "waiting"],
    [run(1, "old"), { name: "check", conclusion: "success" }, "waiting"],
    [run(1, "head"), { name: "check", conclusion: "skipped" }, "waiting"],
    [run(1, "head", "completed", "failure"), { name: "check", conclusion: "skipped" }, "failed"],
    [run(1, "head"), { name: "check", conclusion: "success", status: "completed" }, "passed"],
  ] as const) {
    const { io } = fixture();
    io.api = async (p) =>
      p.includes("/jobs") ? { jobs: [job] } : { workflow_runs: [{ ...workflow, event: "pull_request" }] };
    assert.equal(await fullCheck("head", config, io), want);
  }
});
/** A draft whose newest run passed in the draft days: `next` is the run that going ready starts, once a wait has gone by. */
function draftWithPassedRun(next?: any) {
  const { io, state } = fixture();
  state.pr.draft = true;
  const runs = [{ ...run(1, "head"), event: "pull_request" }];
  const jobsOf: string[] = [];
  const { api } = io;
  io.api = async (path, body, method) => {
    if (path.startsWith("actions/workflows/check.yml")) return { workflow_runs: runs };
    if (path.startsWith("actions/runs/")) {
      jobsOf.push(path);
      return { jobs: [{ name: "check", conclusion: "success", status: "completed" }] };
    }
    return api(path, body, method);
  };
  if (next) {
    io.wait = async () => {
      if (runs.length === 1) runs.push({ ...next, event: "pull_request" });
    };
  }
  return { io, state, jobsOf };
}
test("a run from the draft days does not stand for the full check once ready", async () => {
  const { io, state } = draftWithPassedRun();
  await assert.rejects(() => deliver("example/app", 1, io), /still waiting/);
  assert.ok(state.writes.includes("pulls/1/ready"));
  assert.equal(state.merges, 0);
  assert.ok(!state.statuses.some((s: any) => s.context === "my-review"));
});
test("the run that going ready starts decides, passed or failed", async () => {
  const passed = draftWithPassedRun(run(2, "head"));
  assert.equal((await deliver("example/app", 1, passed.io)).merged, "merged");
  assert.deepEqual(passed.jobsOf, ["actions/runs/2/jobs?filter=latest&per_page=100"]);
  const failed = draftWithPassedRun(run(2, "head", "completed", "failure"));
  await assert.rejects(() => deliver("example/app", 1, failed.io), /检查/);
  assert.equal(failed.state.merges, 0);
});

function queuedFullCheck(status = "queued", age = 10 * 60_000 + 1, jobs: any[] = []) {
  const { io, state } = fixture();
  state.now = Date.parse("2026-11-12T00:00:00Z");
  state.checkRuns = [
    { ...run(10, "head", status, null), event: "pull_request", created_at: new Date(state.now - age).toISOString() },
  ];
  const checkJobs = new Map([[10, jobs]]);
  const jobsRead: number[] = [];
  io.now = () => state.now;
  const { api } = io;
  io.api = async (path, body, method) => {
    if (path.startsWith("actions/workflows/check.yml")) return { workflow_runs: structuredClone(state.checkRuns) };
    const asked = /^actions\/runs\/(\d+)\/jobs/.exec(path);
    if (asked) {
      jobsRead.push(Number(asked[1]));
      return { jobs: checkJobs.get(Number(asked[1])) ?? [] };
    }
    if (path === "pulls/1/draft") {
      state.writes.push(path);
      state.pr.draft = true;
      return {};
    }
    return api(path, body, method);
  };
  return { io, state, checkJobs, jobsRead };
}
const passedJob = { name: "check", status: "completed", conclusion: "success" };
const stalledReason = "已重新触发一次，必需检查仍未开始。请核对 GitHub Actions 和执行器的接单状态，恢复后重新交付。";

test("a missing ready run stalls after ten minutes even when an older passed run exists", async () => {
  for (const runs of [[], [{ ...run(10, "head"), event: "pull_request" }]]) {
    const { io, state, jobsRead } = queuedFullCheck();
    state.checkRuns = runs;
    const readyAt = state.now;
    for (const [age, want] of [
      [0, "waiting"],
      [10 * 60_000, "waiting"],
      [10 * 60_000 + 1, "stalled"],
    ] as const) {
      state.now = readyAt + age;
      assert.equal(await fullCheck("head", config, io, 10, readyAt), want);
    }
    assert.deepEqual(jobsRead, []);
  }
});

test("missing ready runs restart once and get a fresh ten minutes before refusal", async () => {
  const { io, state, jobsRead } = queuedFullCheck();
  state.pr.draft = true;
  let waits = 0;
  io.wait = async () => {
    assert.ok(++waits <= 4);
    assert.deepEqual(
      state.writes.filter((path: string) => /\/(draft|ready)$/.test(path)),
      waits <= 2 ? ["pulls/1/ready"] : ["pulls/1/ready", "pulls/1/draft", "pulls/1/ready"],
    );
    state.now += waits % 2 ? 10 * 60_000 : 1;
  };
  await assert.rejects(
    () => deliver("example/app", 1, io),
    (error) => error instanceof DeliveryRefusal && error.message === stalledReason && error.head === "head",
  );
  assert.equal(waits, 4);
  assert.deepEqual(io.checkRecovery, { head: "head", after: 10 });
  assert.deepEqual(jobsRead, []);
  assert.equal(state.merges, 0);
});

const preliminaryJob = { name: "feedback", status: "completed", conclusion: "success" };

test("finished preliminary jobs cannot hide a required job missing for over ten minutes", async () => {
  for (const status of ["queued", "in_progress", "completed"]) {
    const { io, state } = queuedFullCheck(status, 0, [preliminaryJob]);
    const createdAt = state.now;
    for (const age of [20_000, 10 * 60_000, 10 * 60_000 + 1]) {
      state.now = createdAt + age;
      const want = status !== "completed" && age > 10 * 60_000 ? "stalled" : "waiting";
      assert.equal(await fullCheck("head", config, io), want);
    }
  }
});

test("a missing required job restarts the check and its fresh ready run can merge", async () => {
  const { io, state, checkJobs, jobsRead } = queuedFullCheck("in_progress", 10 * 60_000 + 1, [preliminaryJob]);
  const { api } = io;
  io.api = async (path, body, method) => {
    const result = await api(path, body, method);
    if (path === "pulls/1/ready") {
      state.checkRuns.push({
        ...run(12, "head", "in_progress", null),
        event: "pull_request",
        created_at: new Date(state.now).toISOString(),
      });
      checkJobs.set(12, [preliminaryJob]);
    }
    return result;
  };
  let waits = 0;
  io.wait = async () => {
    assert.equal(++waits, 1);
    assert.deepEqual(
      state.writes.filter((path: string) => /\/(draft|ready)$/.test(path)),
      ["pulls/1/draft", "pulls/1/ready"],
    );
    Object.assign(state.checkRuns[1], { status: "completed", conclusion: "success" });
    checkJobs.set(12, [preliminaryJob, passedJob]);
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.deepEqual(jobsRead, [10, 12, 12]);
  assert.equal(waits, 1);
  assert.equal(state.merges, 1);
});

test("a required job appearing within ten minutes can keep running beyond the stall time", async () => {
  for (const name of ["check", "check (ubuntu-latest)"]) {
    const { io, state, checkJobs } = queuedFullCheck("in_progress", 9 * 60_000, [preliminaryJob]);
    assert.equal(await fullCheck("head", config, io), "waiting");
    checkJobs.set(10, [preliminaryJob, { name, status: "in_progress", conclusion: null }]);
    assert.equal(await fullCheck("head", config, io), "waiting");
    state.now += 20 * 60_000;
    assert.equal(await fullCheck("head", config, io), "waiting");
  }
});

test("an old accepted check without jobs is restarted once and only its new ready run can merge", async () => {
  for (const status of ["queued", "waiting", "pending"]) {
    const { io, state, checkJobs, jobsRead } = queuedFullCheck(status);
    const { api } = io;
    io.api = async (path, body, method) => {
      const result = await api(path, body, method);
      if (path === "pulls/1/draft") {
        state.checkRuns.push({ ...run(11, "head"), event: "pull_request" });
        checkJobs.set(11, [passedJob]);
      }
      if (path === "pulls/1/ready") {
        state.checkRuns.push({ ...run(99, "head"), event: "workflow_dispatch" });
        checkJobs.set(99, [passedJob]);
      }
      return result;
    };
    let waits = 0;
    io.wait = async () => {
      assert.equal(state.pr.draft, false);
      assert.ok(state.writes.includes("pulls/1/ready"));
      waits++;
      state.checkRuns.push({ ...run(12, "head"), event: "pull_request" });
      checkJobs.set(12, [passedJob]);
    };
    assert.equal((await deliver("example/app", 1, io)).merged, "merged");
    assert.deepEqual(
      state.writes.filter((path: string) => /\/(draft|ready)$/.test(path)),
      ["pulls/1/draft", "pulls/1/ready"],
    );
    assert.equal(waits, 1);
    assert.deepEqual(jobsRead, [10, 12]);
    assert.deepEqual(io.checkRecovery, { head: "head", after: 11 });
    assert.equal(state.merges, 1);
  }
});

test("a restarted check that also stalls is refused immediately without a second restart", async () => {
  const { io, state } = queuedFullCheck();
  const { api } = io;
  io.api = async (path, body, method) => {
    const result = await api(path, body, method);
    if (path === "pulls/1/ready")
      state.checkRuns.push({
        ...run(12, "head", "queued", null),
        event: "pull_request",
        created_at: new Date(state.now).toISOString(),
      });
    return result;
  };
  let waits = 0;
  io.wait = async () => {
    assert.ok(state.writes.includes("pulls/1/ready"));
    assert.equal(++waits, 1);
    state.now += 10 * 60_000 + 1;
  };
  await assert.rejects(
    () => deliver("example/app", 1, io),
    (error) => error instanceof DeliveryRefusal && error.message === stalledReason && error.head === "head",
  );
  assert.deepEqual(
    state.writes.filter((path: string) => /\/(draft|ready)$/.test(path)),
    ["pulls/1/draft", "pulls/1/ready"],
  );
  assert.equal(state.merges, 0);
});

test("an accepted check within ten minutes keeps waiting without a restart", async () => {
  for (const age of [20_000, 10 * 60_000]) {
    const { io, state, checkJobs } = queuedFullCheck("queued", age);
    let waits = 0;
    io.wait = async () => {
      assert.equal(++waits, 1);
      Object.assign(state.checkRuns[0], { status: "completed", conclusion: "success" });
      checkJobs.set(10, [passedJob]);
    };
    assert.equal((await deliver("example/app", 1, io)).merged, "merged");
    assert.equal(waits, 1);
    assert.ok(!state.writes.some((path: string) => /\/(draft|ready)$/.test(path)));
  }
});

test("a lone unassigned final check can recover once, only after its own queue has stalled", async () => {
  const { io, state, checkJobs } = queuedFullCheck("in_progress", 30 * 60_000);
  const at = (minutes: number) => new Date(state.now - minutes * 60_000).toISOString();
  const earlier = { ...preliminaryJob, completed_at: at(12), labels: ["build"] };
  const gate = {
    name: "check",
    status: "queued",
    runner_id: 0,
    runner_name: "",
    created_at: at(11),
    labels: ["build"],
  };
  const skipped = { name: "draft", status: "completed", conclusion: "skipped" };
  const { api } = io;
  let extra = 0;
  io.api = async (path, body, method) => {
    const response = await api(path, body, method);
    if (response.jobs) response.total_count = response.jobs.length + extra;
    return response;
  };
  for (const jobs of [
    [gate],
    [skipped, gate],
    [earlier, gate, gate],
    [earlier, gate, { ...earlier, status: "in_progress" }],
    [earlier, { ...gate, status: "waiting" }],
    [earlier, { ...gate, runner_id: 17 }],
    [earlier, { ...gate, runner_name: "assigned" }],
    [earlier, { ...gate, created_at: at(10) }],
    [earlier, { ...gate, labels: ["other"] }],
    [earlier, { ...gate, created_at: undefined }],
    [{ ...earlier, completed_at: at(3) }, gate],
    [
      { ...earlier, completed_at: at(11) },
      { ...gate, created_at: at(12) },
    ],
    [{ ...earlier, conclusion: "failure" }, gate],
  ]) {
    checkJobs.set(10, jobs);
    assert.equal(await fullCheck("head", config, io), "waiting");
  }
  checkJobs.set(10, [earlier, skipped, gate]);
  extra = 1;
  assert.equal(await fullCheck("head", config, io), "waiting");
  extra = 0;
  Object.assign(state.checkRuns[0], { run_attempt: 2 });
  assert.equal(await fullCheck("head", config, io), "waiting");
  Object.assign(state.checkRuns[0], { run_attempt: 1 });
  assert.equal(await fullCheck("head", config, io), "stalled");
  io.wait = async () => {
    assert.ok(state.writes.includes("pulls/1/ready"));
    assert.equal(state.merges, 0);
    state.checkRuns.push({ ...run(11, "head"), event: "pull_request" });
    checkJobs.set(11, [passedJob]);
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.deepEqual(
    state.writes.filter((path: string) => /\/(draft|ready)$/.test(path)),
    ["pulls/1/draft", "pulls/1/ready"],
  );
});

test("an old check with a queued required job keeps waiting for a machine without a restart", async () => {
  for (const name of ["check", "check (ubuntu-latest)"]) {
    const { io, state, checkJobs } = queuedFullCheck("queued", 15 * 60_000, [{ name, status: "queued" }]);
    let waits = 0;
    io.wait = async () => {
      assert.equal(++waits, 1);
      Object.assign(state.checkRuns[0], { status: "completed", conclusion: "success" });
      checkJobs.set(10, [passedJob]);
    };
    assert.equal((await deliver("example/app", 1, io)).merged, "merged");
    assert.equal(waits, 1);
    assert.ok(!state.writes.some((path: string) => /\/(draft|ready)$/.test(path)));
  }
});

test("a finished check that can never pass is not waited on as one still running", async () => {
  for (const jobs of [
    [{ name: "check", status: "completed", conclusion: "skipped" }],
    [{ ...passedJob, name: "lint" }],
  ]) {
    const { io, state } = queuedFullCheck("completed", 60 * 60_000, jobs);
    state.checkRuns[0].conclusion = "success";
    const thrown = await deliver("example/app", 1, io).catch((error) => error);
    assert.match(String(thrown), /still waiting/);
    assert.ok(!(thrown instanceof ChecksStillRunning));
    assert.equal(state.merges, 0);
  }
});

test("the next delivery round remembers the restart only for the same head", async () => {
  const { io, state } = queuedFullCheck();
  state.checkRuns[0].id = 12;
  io.checkRecovery = { head: "head", after: 11 };
  await assert.rejects(() => deliver("example/app", 1, io), { message: stalledReason });
  assert.ok(!state.writes.some((path: string) => /\/(draft|ready)$/.test(path)));
  const next = queuedFullCheck();
  next.io.checkRecovery = { head: "previous", after: 99 };
  await assert.rejects(() => deliver("example/app", 1, next.io), /still waiting/);
  assert.ok(next.state.writes.includes("pulls/1/draft"));
});

test("a matrix job counts as the required job, every leg of it", async () => {
  const done = { conclusion: "success", status: "completed" };
  const leg = (name: string, fields: object = done) => ({ name, ...fields });
  for (const [jobs, conclusion, want] of [
    [[leg("check (ubuntu-latest)"), leg("check (macos-latest)")], "success", "passed"],
    [[leg("check (ubuntu-latest)"), leg("check (macos-latest)", { status: "in_progress" })], null, "waiting"],
    [[leg("check (ubuntu-latest)"), leg("check (macos-latest)", { conclusion: "failure" })], "failure", "failed"],
    [[leg("check-lint"), leg("checkout")], "success", "waiting"],
  ] as const) {
    const { io } = fixture();
    const status = conclusion ? "completed" : "in_progress";
    io.api = async (p) =>
      p.includes("/jobs")
        ? { jobs }
        : { workflow_runs: [{ ...run(1, "head", status, conclusion), event: "pull_request" }] };
    assert.equal(await fullCheck("head", config, io), want);
  }
});
test("a cancelled draft-only workflow does not fail the new ready check", async () => {
  const { io } = fixture();
  io.api = async (p) =>
    p.includes("/jobs")
      ? { jobs: [{ name: "draft", conclusion: "cancelled" }] }
      : { workflow_runs: [{ ...run(1, "head", "completed", "cancelled"), event: "pull_request" }] };
  assert.equal(await fullCheck("head", config, io), "waiting");
});
test("failed full checks never attest or merge and existing auto-merge is confirmed off", async () => {
  const { io, state } = fixture();
  state.pr.auto_merge = {};
  const api = io.api;
  io.api = async (...args) =>
    args[0].startsWith("actions/workflows/check")
      ? { workflow_runs: [{ ...run(1, "head", "completed", "failure"), event: "pull_request" }] }
      : api(...args);
  await assert.rejects(() => deliver("example/app", 1, io), /检查/);
  assert.equal(state.pr.auto_merge, null);
  assert.equal(state.merges, 0);
  assert.ok(!state.statuses.some((s: any) => s.context === "my-review"));
});
// Handed over again on the same commit after a flaky check (aihot-next#3048, #3050 on 2026-12-06): the old failure was
// read back and the change returned at once, until someone re-ran the check by hand.
function failedBefore(io: DeliveryIO, updated = 900_000) {
  const api = io.api;
  io.now = () => 1_000_000;
  const seen = {
    reruns: [] as string[],
    check: {
      ...run(1, "head", "completed", "failure"),
      event: "pull_request",
      updated_at: new Date(updated).toISOString(),
    } as any,
    listed: [] as any[],
    refuse: undefined as Error | undefined,
  };
  io.api = async (path, body, method) => {
    if (path.startsWith("actions/workflows/check")) return { workflow_runs: [seen.listed.shift() ?? seen.check] };
    if (path.includes("rerun")) {
      seen.reruns.push(`${method} ${path}`);
      if (seen.refuse) throw seen.refuse;
      return {};
    }
    return api(path, body, method);
  };
  return seen;
}
test("a check that had failed before this handoff runs its failed jobs again, once, and that result decides", async () => {
  for (const second of ["success", "failure"] as const) {
    const { io, state } = fixture();
    const seen = failedBefore(io);
    const old = seen.check;
    // GitHub takes the request and goes on listing the attempt that failed for a poll or two.
    seen.listed = [old, old, old, old];
    seen.check = { ...old, run_attempt: 2, conclusion: second, updated_at: new Date(1_100_000).toISOString() };
    if (second === "success") assert.equal((await deliver("example/app", 1, io)).merged, "merged");
    else await assert.rejects(() => deliver("example/app", 1, io), /完整检查没有通过/);
    assert.deepEqual(seen.reruns, ["POST actions/runs/1/rerun-failed-jobs"]);
    assert.equal(state.merges, second === "success" ? 1 : 0);
  }
});
test("a re-run that never shows is waited for only so long", async () => {
  const { io, state } = fixture();
  const seen = failedBefore(io);
  let now = 1_000_000;
  io.now = () => (now += 60_000);
  await assert.rejects(() => deliver("example/app", 1, io), /完整检查没有通过/);
  assert.equal(seen.reruns.length, 1);
  assert.equal(state.merges, 0);
});
test("a re-run GitHub refuses leaves the old failure as the answer", async () => {
  const { io, state } = fixture();
  const seen = failedBefore(io);
  seen.refuse = new Error("gh: This workflow run cannot be retried (HTTP 403)");
  await assert.rejects(() => deliver("example/app", 1, io), /完整检查没有通过/);
  assert.equal(seen.reruns.length, 1);
  assert.equal(state.merges, 0);
});
test("GitHub in trouble at the re-run is tried again, not returned as a failed check", async () => {
  const { io, state } = fixture();
  const seen = failedBefore(io);
  seen.refuse = new Error("gh: Bad Gateway (HTTP 502)");
  await assert.rejects(() => deliver("example/app", 1, io), /HTTP 502/);
  assert.equal(state.statuses.filter((status: any) => status.state === "failure").length, 0);
  // The hub's retry, a minute on, with what this handoff kept: the failure still predates the handoff's beginning.
  io.now = () => 1_060_000;
  seen.refuse = undefined;
  seen.listed = [seen.check, seen.check];
  seen.check = { ...seen.check, run_attempt: 2, conclusion: "success", updated_at: new Date(1_100_000).toISOString() };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(seen.reruns.length, 2);
});
test("a check that fails during this handoff is not run again", async () => {
  const { io, state } = fixture();
  const seen = failedBefore(io, 1_050_000);
  await assert.rejects(() => deliver("example/app", 1, io), /完整检查没有通过/);
  assert.deepEqual(seen.reruns, []);
  assert.equal(state.merges, 0);
});
test("syncing main keeps the start of the handoff even if the new check has already failed", async () => {
  const { io, state } = fixture();
  syncing(io, state);
  state.pr.head.sha = "behind";
  io.checkRerun = { head: "behind", began: 800_000, run: 1, attempt: 1 };
  const seen = failedBefore(io, 900_000);
  seen.check.head_sha = "synced-main";
  seen.refuse = new Error("HTTP 403");
  await assert.rejects(() => deliver("example/app", 1, io), /完整检查没有通过/);
  assert.deepEqual(seen.reruns, []);
  assert.deepEqual(io.checkRerun, { head: "synced-main", began: 800_000 });
});
test("a handoff that goes on in a later round keeps its beginning and its one re-run", async () => {
  // The round waiting on a long check ends and the next takes over: a failure in between happened during this handoff.
  const during = fixture();
  const first = failedBefore(during.io, 900_000);
  during.io.checkRerun = { head: "head", began: 800_000 };
  await assert.rejects(() => deliver("example/app", 1, during.io), /完整检查没有通过/);
  assert.deepEqual(first.reruns, []);
  // The re-run was asked for in the earlier round and failed too.
  const again = fixture();
  const second = failedBefore(again.io, 900_000);
  second.check = { ...second.check, run_attempt: 2 };
  again.io.checkRerun = { head: "head", began: 950_000, run: 1, attempt: 1 };
  await assert.rejects(() => deliver("example/app", 1, again.io), /完整检查没有通过/);
  assert.deepEqual(second.reruns, []);
});
test("auto-merge cancellation reads back dropped requests and refuses unknown state", async () => {
  const { io, state } = fixture();
  state.pr.auto_merge = {};
  io.disableAuto = async () => {
    state.pr.auto_merge = null;
    throw new Error("lost");
  };
  await disableAuto(1, io);
  state.pr.auto_merge = {};
  io.disableAuto = async () => {};
  io.wait = async () => {};
  await assert.rejects(() => disableAuto(1, io), /自动合并/);
});
test("auto-merge read-back failure is retried but never treated as disabled", async () => {
  const { io } = fixture();
  let reads = 0;
  io.wait = async () => {};
  io.api = async () => {
    if (++reads === 1) throw new Error("HTTP 502");
    return { auto_merge: null };
  };
  await disableAuto(1, io);
  assert.equal(reads, 2);
  reads = 0;
  io.api = async () => {
    reads++;
    throw new Error("HTTP 502");
  };
  await assert.rejects(() => disableAuto(1, io), /无法确认自动合并/);
  assert.equal(reads, 3);
});
test("live health cannot hide incomplete or failed Ship", async () => {
  for (const [status, conclusion] of [
    ["in_progress", null],
    ["completed", "failure"],
    ["completed", "cancelled"],
  ] as const) {
    const { io } = fixture();
    io.api = async () => ({ workflow_runs: [run(1, "merged", status, conclusion)] });
    await assert.rejects(() => waitLive("merged", config, io));
  }
});
test("a completed delivery ignores later queued/failed releases; a successor needs to be live", async () => {
  for (const status of ["queued", "completed"]) {
    const { io } = fixture();
    io.contains = async (a, b) => a === b || (a === "merged" && b === "later");
    io.api = async () => ({ workflow_runs: [run(), run(2, "later", status, "failure")] });
    await waitLive("merged", config, io);
  }
  const { io } = fixture();
  io.contains = async (a, b) => a === b || (a === "merged" && b === "later");
  io.api = async () => ({ workflow_runs: [run(1, "merged", "completed", "cancelled"), run(2, "later")] });
  await assert.rejects(() => waitLive("merged", config, io), /waiting/);
  io.live = async () => ({ sha: "later", release: "later" });
  await waitLive("merged", config, io);
});

test("full check starts before review by default and waits until after review when ready_after_review is set", async () => {
  for (const readyAfterReview of [false, true]) {
    const { io, state } = fixture();
    state.pr.draft = true;
    const order: string[] = [];
    const baseApi = io.api;
    const cfg = settings({
      repo: "example/app",
      internal: ["docs/**/*.md"],
      check: { workflow: "check.yml", job: "check", ...(readyAfterReview ? { ready_after_review: true } : {}) },
      review: { points: "AGENTS.md", status: "my-review" },
    });
    const runs = [{ ...run(1, "head"), event: "pull_request" }];
    io.api = async (path, body, method) => {
      if (path.startsWith("contents/ops/delivery.json"))
        return { content: Buffer.from(JSON.stringify(cfg)).toString("base64") };
      if (path === "pulls/1/ready") {
        order.push("ready");
        state.pr.draft = false;
        runs.push({ ...run(2, "head"), event: "pull_request" });
        return {};
      }
      if (path.startsWith("actions/workflows/check.yml")) return { workflow_runs: runs };
      if (path.startsWith("actions/runs/"))
        return { jobs: [{ name: "check", conclusion: "success", status: "completed" }] };
      return baseApi(path, body, method);
    };
    io.review = async () => {
      order.push("review");
      return [];
    };
    assert.equal((await deliver("example/app", 1, io)).merged, "merged");
    assert.deepEqual(order, readyAfterReview ? ["review", "ready"] : ["ready", "review"]);
  }
});

test("a project that does not follow main merges the checked head when main moves on, with or without the merge lock", async () => {
  for (const locked of [false, true]) {
    const { io, state } = fixture();
    syncing(io, state);
    const baseApi = io.api;
    const cfg = { ...config, check: { workflow: "check.yml", job: "check", follow_main: false } };
    io.api = async (path, body, method) =>
      path.startsWith("contents/ops/delivery.json")
        ? { content: Buffer.from(JSON.stringify(cfg)).toString("base64") }
        : baseApi(path, body, method);
    if (locked) {
      io.withMergeLock = async (fn) => {
        state.main = "new-main";
        return fn();
      };
    } else {
      io.review = async () => {
        state.reviewed++;
        state.main = "new-main";
        return [];
      };
    }
    assert.equal((await deliver("example/app", 1, io)).merged, "merged");
    assert.equal(state.reviewed, 1);
    assert.equal(state.merges, 1);
    assert.ok(!state.writes.includes("pulls/1/update-branch"));
    assert.deepEqual(
      state.statuses.filter((s: any) => s.context === "my-review").map((s: any) => s.path),
      ["statuses/head"],
    );
  }
});
test("a project that does not follow main still syncs a branch that starts behind, before its one check", async () => {
  const { io, state } = fixture();
  syncing(io, state);
  state.main = "new-main";
  const baseApi = io.api;
  const cfg = { ...config, check: { workflow: "check.yml", job: "check", follow_main: false } };
  io.api = async (path, body, method) =>
    path.startsWith("contents/ops/delivery.json")
      ? { content: Buffer.from(JSON.stringify(cfg)).toString("base64") }
      : baseApi(path, body, method);
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.equal(state.writes.filter((path: string) => path === "pulls/1/update-branch").length, 1);
  assert.equal(state.reviewed, 1);
});

test("withMergeLock leaves review, initial check and Ship outside the per-repo lock", async () => {
  const { io, state } = fixture();
  const events: string[] = [];
  let locked = false;
  io.withMergeLock = async (fn) => {
    events.push("lock:enter");
    locked = true;
    try {
      return await fn();
    } finally {
      locked = false;
      events.push("lock:exit");
    }
  };
  io.review = async () => {
    events.push(`review:locked=${locked}`);
    return [];
  };
  const baseMerge = io.merge;
  io.merge = async (target, cfg) => {
    events.push(`merge:locked=${locked}`);
    await baseMerge(target, cfg);
  };
  io.live = async () => {
    events.push(`live:locked=${locked}`);
    return { sha: "merged", release: "merged" };
  };
  assert.equal((await deliver("example/app", 1, io)).merged, "merged");
  assert.deepEqual(events, [
    "review:locked=false",
    "lock:enter",
    "merge:locked=true",
    "lock:exit",
    "live:locked=false",
  ]);
});

test("check and release wait for a replacement after a long unassigned cancellation, without accepting it", async () => {
  const { io } = fixture();
  const time = Date.parse("2026-01-10T10:00:00Z");
  let now = time;
  io.now = () => now;
  const cancelled = {
    ...run(42, "merged", "completed", "cancelled"),
    updated_at: new Date(time).toISOString(),
    run_attempt: 1,
  };
  const job = {
    name: "check",
    status: "completed",
    conclusion: "cancelled",
    runner_id: 0,
    runner_name: "",
    steps: [],
    created_at: new Date(time - 360000).toISOString(),
    completed_at: cancelled.updated_at,
  };
  io.api = async (path) =>
    path.includes("/jobs")
      ? { jobs: [job], total_count: 1 }
      : { workflow_runs: [{ ...cancelled, event: path.includes("pull_request") ? "pull_request" : "push" }] };
  io.wait = async () => {
    throw new Error("still waiting");
  };
  assert.equal(await fullCheck("merged", config, io), "waiting");
  await assert.rejects(() => waitLive("merged", config, io), /still waiting/);
  job.runner_id = 17;
  assert.equal(await fullCheck("merged", config, io), "failed");
  await assert.rejects(() => waitLive("merged", config, io), DeliveryRefusal);
  job.runner_id = 0;
  now += 181000;
  assert.equal(await fullCheck("merged", config, io), "failed");
  await assert.rejects(() => waitLive("merged", config, io), DeliveryRefusal);
  now = time;
  io.wait = async () => {
    Object.assign(cancelled, { run_attempt: 2, conclusion: "success" });
    job.conclusion = "success";
  };
  assert.equal((await waitLive("merged", config, io))?.phase, "live");
  assert.equal(await fullCheck("merged", config, io), "passed");
});
