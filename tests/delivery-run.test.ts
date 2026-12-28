// Failure modes: an owner question with backticks in its title or text cuts the receipt short; a short commit from the health
// check can't be fetched, so every change needs a release and a docs-only PR never finishes; a failure on an ordinary issue is
// covered up by the 404 from looking it up as a PR; one item whose label record can't be read fails the whole poll; a failed
// round writes its error over the delivery status, so the next one forgets the commit had findings and reviews it again;
// an obsolete Ship run requires a remote compare that fails, hiding the successful release of this merge; a manual retry
// reuses its scratch folder and fails because the origin already exists; closing a labelled PR leaves its status pending;
// a restarted check that still has no jobs is counted as an execution error instead of returned with its cause and notice;
// syncing main before a restart saves that restart under the old head, so the next round restarts the same check again;
// answering a finding without a new commit lets the commit with findings through; a suggestion returns the change; a full check
// that is still running when the round's half hour is up uses up one of the five tries, so a slow check is returned;
// the poll asks GitHub one question at a time, so a change handed over waits behind twenty seconds of questions; without a
// notify command, a check that fails while the handoff waits, or before the hub retries a refused round, is taken for one that
// failed before the delivery was asked for and run again, or so is one failing before a handoff GitHub turned away at first
// comes back; a long repository name makes a polled event's type too long, and the whole receipt is turned away; waiters
// that find a dead owner's merge lock at the same moment each remove the lock another has just taken, so two merge at once.
// Nothing here reaches GitHub: `gh` is a stand-in first on PATH, and the Git remote is a local folder.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { waitLive } from "../plugins/delivery/delivery.ts";
import { createIO, github, isGitHubHiccup, pages, type DeliveryOptions } from "../plugins/delivery/github.ts";
import { poll } from "../plugins/delivery/poll.ts";
import { settings } from "../plugins/delivery/project.ts";
import { run } from "../plugins/delivery/run.ts";
import { readMessage, resultFrom } from "../worker/contract.ts";

const root = mkdtempSync(join(tmpdir(), "agent-autoloop-delivery-run-"));
after(() => rmSync(root, { recursive: true, force: true }));
const bin = join(root, "bin");
const routes = join(root, "routes.json");
const calls = join(root, "calls.txt");
const statuses = join(root, "statuses.txt");
const bodies = join(root, "bodies.json");
mkdirSync(bin);
writeFileSync(
  join(bin, "gh"),
  `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { FAKE_GH_CALLS, FAKE_GH_ROUTES, FAKE_GH_STATUSES, FAKE_GH_BODIES } = process.env;
const args = process.argv.slice(2);
appendFileSync(FAKE_GH_CALLS, args.join(" ") + "\\n");
if (process.env.FAKE_GH_SPANS) {
  const spans = process.env.FAKE_GH_SPANS;
  appendFileSync(spans, "b");
  process.on("exit", () => appendFileSync(spans, "e"));
  // Hold each question until the rest of its batch has started (FAKE_GH_BATCHES: the running totals at which a batch
  // is whole), giving up after a few seconds. A slow machine starting processes late then can't split a batch, and
  // questions asked one at a time still never overlap.
  const started = () => readFileSync(spans, "utf8").split("b").length - 1;
  const batch = Number(process.env.FAKE_GH_BATCHES.split(",").find((total) => Number(total) >= started()));
  const deadline = Date.now() + 3000;
  while (started() < batch && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
const answer = JSON.parse(readFileSync(FAKE_GH_ROUTES, "utf8"))[args[1]];
const written = /\\/statuses\\/(\\w+)$/.exec(args[1]);
const asked = /\\/commits\\/(\\w+)\\/status\\?/.exec(args[1]);
const listing = /\\/commits\\/(\\w+)\\/statuses\\?/.exec(args[1]);
const pr = /\\/pulls\\/\\d+$/.test(args[1]);
if (args[1] === "user") { console.log("42"); process.exit(0); }
if (answer?.raw !== undefined) {
  process.stdout.write(answer.raw);
  if (answer.stderr) console.error(answer.stderr);
  process.exit(answer.exitCode ?? 0);
}
if (answer?.fail || (answer === undefined && !written && !asked && !listing)) {
  console.error(answer?.fail ?? "gh: Not Found (HTTP 404)");
  process.exit(1);
}
if (answer?.routes && !args.includes("--undo")) {
  const table = JSON.parse(readFileSync(FAKE_GH_ROUTES, "utf8"));
  writeFileSync(FAKE_GH_ROUTES, JSON.stringify({ ...table, ...answer.routes }));
}
if (written) {
  appendFileSync(FAKE_GH_STATUSES, JSON.stringify({ sha: written[1], creator: { id: 42 }, ...JSON.parse(readFileSync(0, "utf8")) }) + "\\n");
  console.log("{}");
} else if (asked) {
  const lines = readFileSync(FAKE_GH_STATUSES, "utf8").split("\\n").filter(Boolean);
  const newestFirst = lines.map((line) => JSON.parse(line)).filter((item) => item.sha === asked[1]).reverse();
  console.log(JSON.stringify({ statuses: newestFirst.filter((item, at) => newestFirst.findIndex((other) => other.context === item.context) === at) }));
} else if (listing && answer === undefined) {
  const rows = readFileSync(FAKE_GH_STATUSES, "utf8").split("\\n").filter(Boolean).map(JSON.parse);
  console.log(JSON.stringify([rows.filter((item) => item.sha === listing[1]).reverse()]));
} else if (pr) {
  const bodies = JSON.parse(readFileSync(FAKE_GH_BODIES, "utf8"));
  if (args.includes("PATCH")) {
    bodies[args[1]] = JSON.parse(readFileSync(0, "utf8")).body;
    writeFileSync(FAKE_GH_BODIES, JSON.stringify(bodies));
  }
  console.log(JSON.stringify({ ...answer, body: bodies[args[1]] ?? answer.body }));
} else {
  console.log(JSON.stringify(args.includes("--slurp") ? [answer] : answer));
}
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;
process.env.FAKE_GH_ROUTES = routes;
process.env.FAKE_GH_CALLS = calls;
process.env.FAKE_GH_STATUSES = statuses;
process.env.FAKE_GH_BODIES = bodies;
process.env.AGENT_AUTOLOOP_REVIEW_SESSIONS = join(root, "review-sessions");
writeFileSync(statuses, "");
writeFileSync(bodies, "{}");
/** What the stand-in answers from here on, by the path after `gh api`, and a clean list of what it was asked. */
const answers = (table: object) => {
  writeFileSync(routes, JSON.stringify(table));
  writeFileSync(calls, "");
};
const issue = (number: number, fields: object = {}) => ({
  number,
  state: "open",
  title: "需要决定",
  body: "请决定",
  html_url: `https://github.com/example/app/issues/${number}`,
  labels: [{ name: "ask-owner" }],
  ...fields,
});
const about = (number: number) => ({ events: [{ subject: `example/app#${number}` }] });

test("an owner question with backticks reaches the hub whole", async () => {
  const title = "```标题";
  answers({ "repos/example/app/issues/5": issue(5, { title, body: "还有\n```\n没收尾的代码块" }) });
  const { problem, receipt } = readMessage(await run("example/app", about(5)));
  assert.equal(problem, undefined);
  const [card] = (receipt as any).ask;
  assert.equal(card.title, title);
  assert.match(card.text, /没收尾的代码块/);
});

const remote = join(root, "remote");
const gitConfig = join(root, "gitconfig");
writeFileSync(
  gitConfig,
  `[url "file://${remote}"]\n\tinsteadOf = https://github.com/example/app.git\n[user]\n\tname = t\n\temail = t@t\n`,
);
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: remote, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function publish(name: string, words: string) {
  writeFileSync(join(remote, name), words);
  git("add", "-A");
  git("commit", "-q", "-m", words);
  return git("rev-parse", "HEAD");
}
mkdirSync(join(remote, "docs"), { recursive: true });
git("init", "-q", "-b", "main");
writeFileSync(join(remote, "app.ts"), "1");
writeFileSync(join(remote, "AGENTS.md"), "## 审查要点\n要点\n");
const live = publish("docs/a.md", "first");
const docsOnly = publish("docs/a.md", "second");
const code = publish("app.ts", "2");
const internal = ["docs/*.md"];
const ioIn = (name: string, options?: DeliveryOptions) => {
  const folder = join(root, name);
  mkdirSync(folder);
  return createIO("example/app", folder, options);
};

test("a short commit from the health check is made full before comparing", async () => {
  const short = live.slice(0, 7);
  answers({ [`repos/example/app/commits/${short}`]: { sha: live } });
  const io = ioIn("short");
  assert.equal(await io.releaseRequired(short, docsOnly, internal), false);
  assert.equal(await io.releaseRequired(short, code, internal), true);
});
test("a full commit is compared as it is, without asking GitHub", async () => {
  answers({});
  const io = ioIn("full");
  assert.equal(await io.releaseRequired(live, docsOnly, internal), false);
  assert.ok(!readFileSync(calls, "utf8").includes("commits/"));
});
test("a short commit GitHub doesn't know means a release", async () => {
  answers({});
  assert.equal(await ioIn("unknown").releaseRequired("abcdef0", docsOnly, internal), true);
});

test("Ship uses local ancestry for older runs and the short healthy version", async () => {
  answers({
    "repos/example/app/actions/workflows/ship.yml/runs?branch=main&event=push&per_page=100": {
      workflow_runs: [
        { id: 2, event: "push", head_sha: docsOnly, status: "completed", conclusion: "success" },
        { id: 1, event: "push", head_sha: live, status: "completed", conclusion: "success" },
      ],
    },
    [`repos/example/app/compare/${docsOnly}...${live}`]: { fail: "gh: HTTP 502" },
  });
  const io = ioIn("ship-history");
  io.live = async () => ({ sha: live.slice(0, 7), release: "live-before" });
  const config = settings({
    repo: "example/app",
    internal,
    review: { points: "AGENTS.md" },
    health: { url: "https://example.invalid/health", field: "commit", pattern: "(?<sha>[0-9a-f]{7,40})" },
  });
  assert.deepEqual(await waitLive(docsOnly, config, io), { phase: "docs_only", ship: 2, release: "live-before" });
  assert.doesNotMatch(readFileSync(calls, "utf8"), /compare\/|commits\//);
});

test("a manual retry can fetch main in its existing scratch folder", async () => {
  const folder = join(root, "retry-objects");
  const first = createIO("example/app", folder);
  await first.prepareShip?.();
  const retry = createIO("example/app", folder);
  await retry.prepareShip?.();
  assert.equal(await retry.contains(live, docsOnly), true);
});

test("the toolkit trusts only a commit on main containing its latest tool changes", async () => {
  const installedFile = `repos/example/app/contents/ops/delivery/kit.json?ref=${code}`;
  const checks = (installed: string, onMain: string, current: string) => ({
    [installedFile]: { content: Buffer.from(JSON.stringify({ kit: installed })).toString("base64") },
    "repos/example/tools/git/ref/heads/main": { object: { sha: code } },
    [`repos/example/tools/commits?sha=${code}&path=delivery&per_page=1`]: [{ sha: docsOnly }],
    [`repos/example/tools/compare/${installed}...${code}`]: { status: onMain },
    [`repos/example/tools/compare/${docsOnly}...${installed}`]: { status: current },
  });
  const io = ioIn("kit", { toolkit: "example/tools" });
  answers(checks(docsOnly, "ahead", "identical"));
  assert.equal(await io.verifyTools?.(code), null);
  answers(checks(live, "ahead", "behind"));
  assert.match((await io.verifyTools?.(code)) ?? "", /不是 main 上的最新版/);
  answers(checks(live, "diverged", "ahead"));
  assert.match((await io.verifyTools?.(code)) ?? "", /不是 main 上的最新版/);
  assert.equal(ioIn("own-kit", { toolkit: "example/app" }).verifyTools, undefined);
});

test("GitHub's own 5xx and GraphQL failures keep their classification through the CLI", async () => {
  const api = github("example/app");
  for (const failure of ["gh: something failed (HTTP 502)", "Something went wrong while executing your query"]) {
    answers({ "repos/example/app/pulls/1": { fail: failure } });
    await assert.rejects(() => api("pulls/1"), isGitHubHiccup);
  }
  answers({ "repos/example/app/pulls/1": { fail: "secondary rate limit (HTTP 403)" } });
  await assert.rejects(
    () => api("pulls/1"),
    (error) => !isGitHubHiccup(error),
  );
});

test("draft and ready use the GitHub CLI's PR transitions", async () => {
  answers({ ready: {} });
  const api = github("example/app");
  await api("pulls/8/draft", {}, "POST");
  await api("pulls/8/ready", {}, "POST");
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
    "pr ready 8 --repo example/app --undo",
    "pr ready 8 --repo example/app",
  ]);
});

test("a failure on an ordinary issue is reported as it happened", async () => {
  answers({
    "repos/example/app/issues/5": issue(5),
    "repos/example/app/issues/5/labels/ask-owner": { fail: "permission denied" },
  });
  const answered = { ...about(5), answers: [{ text: "已处理" }] };
  await assert.rejects(() => run("example/app", answered), /permission denied/);
  assert.ok(!readFileSync(calls, "utf8").includes("pulls/5"));
});
test("a failed delivery still marks the commit it stopped on", async () => {
  const fork = { number: 7, state: "open", labels: [{ name: "deliver" }], base: { ref: "main" } };
  const pr = { ...fork, head: { sha: "abc", repo: { full_name: "fork/app" } } };
  answers({
    "repos/example/app/issues/7": { ...fork, pull_request: {} },
    "repos/example/app/pulls/7": pr,
    "repos/example/app/statuses/abc": {},
  });
  await assert.rejects(() => run("example/app", about(7)), /本仓库/);
  assert.match(readFileSync(calls, "utf8"), /statuses\/abc --method POST/);
});
test("an item whose label record can't be read does not hold up the others", async () => {
  answers({
    "repos/example/app/issues?state=all&labels=deliver&per_page=100": [
      { number: 1, pull_request: {} },
      { number: 2, pull_request: {} },
    ],
    "repos/example/app/issues?state=all&labels=ask-owner&per_page=100": [],
    "repos/example/app/issues/1/events?per_page=100": [],
    "repos/example/app/issues/2/events?per_page=100": [{ event: "labeled", id: 9, label: { name: "deliver" } }],
    "repos/example/app/pulls/1": { state: "open", head: { sha: "aaa" } },
    "repos/example/app/pulls/2": { state: "open", head: { sha: "bbb" } },
  });
  const events = await poll("example/app");
  assert.deepEqual(
    events.map((event) => event.id),
    ["example/app#1:0:aaa", "example/app#2:9:bbb"],
  );
});
test("the poll asks its questions together, not one after another", async () => {
  const spans = join(root, "spans.txt");
  writeFileSync(spans, "");
  answers({
    "repos/example/app/issues?state=all&labels=deliver&per_page=100": [
      { number: 1, pull_request: {} },
      { number: 2, pull_request: {} },
    ],
    "repos/example/app/issues?state=all&labels=ask-owner&per_page=100": [],
    "repos/example/app/issues/1/events?per_page=100": [{ event: "labeled", id: 8, label: { name: "deliver" } }],
    "repos/example/app/issues/2/events?per_page=100": [{ event: "labeled", id: 9, label: { name: "deliver" } }],
    "repos/example/app/pulls/1": { state: "open", head: { sha: "aaa" } },
    "repos/example/app/pulls/2": { state: "open", head: { sha: "bbb" } },
  });
  process.env.FAKE_GH_SPANS = spans;
  process.env.FAKE_GH_BATCHES = "2,6";
  try {
    const events = await poll("example/app");
    assert.deepEqual(
      events.map((event) => event.id),
      ["example/app#1:8:aaa", "example/app#2:9:bbb"],
    );
  } finally {
    delete process.env.FAKE_GH_SPANS;
    delete process.env.FAKE_GH_BATCHES;
  }
  // Both label lists overlap, then both items' events and pull requests are in flight at once.
  const trace = readFileSync(spans, "utf8");
  assert.match(trace, /^bb/);
  let open = 0;
  let most = 0;
  for (const mark of trace) most = Math.max(most, (open += mark === "b" ? 1 : -1));
  assert.ok(most >= 4, trace);
});

test("a long repository name gives every polled event a type within the protocol, and one that fits keeps its own", async () => {
  // GitHub allows a 39-character owner and a 100-character name; at 41 the type of an unattended return reached 65.
  const repos = [
    "org/" + "a".repeat(36),
    "org/" + "a".repeat(37),
    "org/" + "a".repeat(41),
    "o".repeat(39) + "/" + "a".repeat(100),
  ];
  for (const repo of repos) {
    const order = "&sort=created&direction=asc";
    answers({
      [`repos/${repo}/issues?state=all&labels=deliver&per_page=100${order}`]: [
        { number: 1, pull_request: {} },
        { number: 3, state: "open" },
      ],
      [`repos/${repo}/issues?state=all&labels=ask-owner&per_page=100${order}`]: [],
      // findings()（dispatch 模式）另发一次不带 order 的 deliver 列表，并查每个开放 PR 的状态。
      [`repos/${repo}/issues?state=all&labels=deliver&per_page=100`]: [
        { number: 1, pull_request: {} },
        { number: 3, state: "open" },
      ],
      [`repos/${repo}/commits/aaa/status?per_page=100`]: { raw: JSON.stringify({ statuses: [] }) },
      [`repos/${repo}/issues/1/events?per_page=100`]: [{ event: "labeled", id: 8, label: { name: "deliver" } }],
      [`repos/${repo}/issues/3/events?per_page=100`]: [{ event: "labeled", id: 9, label: { name: "deliver" } }],
      [`repos/${repo}/pulls/1`]: { state: "open", head: { sha: "aaa" } },
      [`repos/${repo}/issues?state=all&labels=deliver-attended&per_page=100`]: [
        { number: 2, pull_request: {}, labels: [{ name: "deliver-attended" }] },
      ],
      [`repos/${repo}/pulls/2`]: {
        state: "open",
        head: { sha: "bbb" },
        labels: [{ name: "deliver-attended" }],
        html_url: `https://github.com/${repo}/pull/2`,
      },
      [`repos/${repo}/commits/bbb/status?per_page=100`]: {
        raw: JSON.stringify({
          statuses: [{ id: 1, state: "failure", context: "delivery", created_at: "2020-01-01T00:00:00Z" }],
        }),
      },
    });
    const events = await poll(repo, true);
    const { problem } = resultFrom({ outcome: "done", receipt: { events } }, {});
    assert.equal(problem, undefined, repo);
    const kinds = ["pr", "issue", "unacknowledged"];
    assert.deepEqual(
      events.map((event) => event.type.slice(event.type.lastIndexOf(".") + 1)),
      kinds,
    );
    // Routing rules name each type that fits as they always have; only one that would pass 64 characters is cut, so at
    // 45 characters the pull request's type stays whole while the unattended one is cut.
    for (const [at, kind] of kinds.entries()) {
      const whole = `delivery.${repo.replace("/", ".")}.${kind}`;
      if (whole.length <= 64) assert.equal(events[at].type, whole);
      else assert.equal(events[at].type.length, 64, events[at].type);
    }
  }
});

const reviewer = join(root, "reviewer.mjs");
const plan = join(root, "plan.json");
const reviews = join(root, "reviews.txt");
writeFileSync(
  reviewer,
  `import fs from "node:fs";
for await (const _ of process.stdin);
fs.appendFileSync(${JSON.stringify(reviews)}, "x");
const { findings } = JSON.parse(fs.readFileSync(${JSON.stringify(plan)}, "utf8"));
console.log(JSON.stringify({ findings }));
`,
);
/** What the stand-in reviewer finds. */
const reviewFinds = (findings: object[]) => writeFileSync(plan, JSON.stringify({ findings }));
const timesReviewed = () => readFileSync(reviews, "utf8").length;
const lastStatus = (context: string) =>
  readFileSync(statuses, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((item) => item.context === context)
    .at(-1);
const startOver = () => {
  writeFileSync(statuses, "");
  writeFileSync(reviews, "");
  writeFileSync(bodies, "{}");
};
const settingsPath = `repos/example/app/contents/ops/delivery.json?ref=${live}`;
const settingsFile = {
  content: Buffer.from(
    JSON.stringify({
      repo: "example/app",
      internal,
      review: { points: "AGENTS.md", status: "my-review", command: [process.execPath, reviewer] },
      health: { url: "http://127.0.0.1:1/health", field: "commit", pattern: "(?P<sha>[0-9a-f]{40})" },
    }),
  ).toString("base64"),
};
const openPr = {
  number: 8,
  state: "open",
  draft: false,
  merged_at: null,
  merge_commit_sha: null,
  auto_merge: null,
  labels: [{ name: "deliver" }],
  head: { sha: code, repo: { full_name: "example/app" } },
  base: { ref: "main" },
  user: { login: "owner" },
};
/** PR 8 of the local remote, on its way to main at the first commit. */
const delivering = (pr: object) => ({
  "repos/example/app/issues/8": { number: 8, labels: [{ name: "deliver" }], pull_request: {} },
  "repos/example/app/pulls/8": pr,
  "repos/example/app/git/ref/heads/main": { object: { sha: live } },
  [settingsPath]: settingsFile,
  [`repos/example/app/compare/${live}...${code}`]: { status: "ahead" },
});
test("a closed unmerged handoff records failure before clearing its queue labels", async () => {
  startOver();
  answers({ ...delivering({ ...openPr, state: "closed" }), edit: {} });
  const phases: string[] = [];
  const message = await run("example/app", about(8), true, {
    notifyCommand: join(root, "must-not-notify"),
    report: (phase) => {
      phases.push(phase);
    },
  });
  assert.match(message, /已关闭/);
  assert.equal(lastStatus("delivery")?.state, "failure");
  assert.match(lastStatus("delivery").description, /已关闭/);
  assert.deepEqual(phases, ["returned"]);
  const called = readFileSync(calls, "utf8");
  assert.ok(called.indexOf(`/statuses/${code}`) < called.indexOf("labels/deliver"));
});

test("a check restarted after syncing main is saved under the synchronized head when GitHub fails", async (t) => {
  startOver();
  reviewFinds([]);
  const began = Date.parse("2026-11-12T00:00:00Z");
  t.mock.method(Date, "now", () => began);
  const checks = `repos/example/app/actions/workflows/check.yml/runs?head_sha=${code}&event=pull_request&per_page=100`;
  const queued = { head_sha: code, event: "pull_request", status: "queued", created_at: "2026-11-11T00:00:00Z" };
  answers({
    ...delivering({ ...openPr, head: { ...openPr.head, sha: docsOnly } }),
    "repos/example/app/git/ref/heads/main": { object: { sha: code } },
    [`repos/example/app/contents/ops/delivery.json?ref=${code}`]: settingsFile,
    [`repos/example/app/compare/${code}...${docsOnly}`]: { status: "behind" },
    [`repos/example/app/compare/${docsOnly}...${code}`]: { status: "ahead" },
    "repos/example/app/pulls/8/update-branch": { routes: { "repos/example/app/pulls/8": openPr } },
    [checks]: { workflow_runs: [{ ...queued, id: 10 }] },
    "repos/example/app/actions/runs/10/jobs?filter=latest&per_page=100": { jobs: [] },
    ready: { routes: { [checks]: { workflow_runs: [{ ...queued, id: 12 }] } } },
    "repos/example/app/actions/runs/12/jobs?filter=latest&per_page=100": { fail: "gh: HTTP 502" },
  });
  const message = readMessage(
    await run("example/app", about(8), true, { notifyCommand: join(root, "must-not-notify") }),
  );
  assert.equal(message.problem, undefined);
  const [retry] = (message.receipt as any).later;
  assert.deepEqual(JSON.parse(retry.about), {
    head: code,
    github: 1,
    execution: 0,
    checkAfter: 10,
    checkRerun: { head: code, began },
  });
  assert.deepEqual(
    readFileSync(calls, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("pr ready")),
    ["pr ready 8 --repo example/app --undo", "pr ready 8 --repo example/app"],
  );
});

test("an execution error says its cause in the round's result", async (t) => {
  startOver();
  reviewFinds([]);
  t.mock.method(Date, "now", () => Date.parse("2026-11-12T00:00:00Z"));
  const checks = `repos/example/app/actions/workflows/check.yml/runs?head_sha=${code}&event=pull_request&per_page=100`;
  const started = { head_sha: code, event: "pull_request", status: "in_progress", created_at: "2026-11-12T00:00:00Z" };
  answers({
    ...delivering({ ...openPr, head: { ...openPr.head, sha: docsOnly } }),
    "repos/example/app/git/ref/heads/main": { object: { sha: code } },
    [`repos/example/app/contents/ops/delivery.json?ref=${code}`]: settingsFile,
    [`repos/example/app/compare/${code}...${docsOnly}`]: { status: "behind" },
    [`repos/example/app/compare/${docsOnly}...${code}`]: { status: "ahead" },
    "repos/example/app/pulls/8/update-branch": { routes: { "repos/example/app/pulls/8": openPr } },
    [checks]: { workflow_runs: [{ ...started, id: 10 }] },
    "repos/example/app/actions/runs/10/jobs?filter=latest&per_page=100": { fail: "审查超过 30 分钟没有完成，已停止" },
  });
  const message = readMessage(
    await run("example/app", about(8), true, { notifyCommand: join(root, "must-not-notify") }),
  );
  assert.match(String(message.summary), /交付步骤暂时出错（.*审查超过 30 分钟没有完成，已停止.*），一分钟后接着查/);
  const [retry] = (message.receipt as any).later;
  const saved = JSON.parse(retry.about);
  assert.equal(saved.execution, 1);
  assert.equal(saved.head, code);
  assert.equal(saved.checkRerun.head, code);
});

test("a full check still running past the round's half hour comes back in a minute without using up a try", async (t) => {
  const started = Date.parse("2026-11-12T00:00:00Z");
  for (const handedOff of [false, true]) {
    startOver();
    reviewFinds([]);
    answers({
      ...delivering(openPr),
      [`repos/example/app/actions/workflows/check.yml/runs?head_sha=${code}&event=pull_request&per_page=100`]: {
        workflow_runs: [
          { id: 13, head_sha: code, event: "pull_request", status: "in_progress", created_at: "2026-11-12T00:00:00Z" },
        ],
      },
      "repos/example/app/actions/runs/13/jobs?filter=latest&per_page=100": {
        jobs: [{ name: "check", status: "in_progress", conclusion: null }],
      },
    });
    let clockReads = 0;
    // The round's own clock starts at the first read; every later read is past its half hour, so nothing sleeps.
    t.mock.method(Date, "now", () => started + (clockReads++ === 0 ? 0 : 31 * 60_000));
    const phases: { phase: string; detail?: string }[] = [];
    const timers = [{ key: "delivery-retry", about: JSON.stringify({ head: code, github: 2, execution: 4 }) }];
    const options = {
      ...(handedOff ? { notifyCommand: join(root, "must-not-notify") } : {}),
      report: (phase: string, _head: string, metadata?: { detail?: string }) => {
        phases.push({ phase, detail: metadata?.detail });
      },
    };
    const message = readMessage(await run("example/app", { ...about(8), timers }, true, options as any));
    t.mock.restoreAll();
    assert.match(String(message.summary), /完整检查还在跑/);
    const [retry] = (message.receipt as any).later;
    assert.equal(retry.at, new Date(started + 32 * 60_000).toISOString());
    // Handed off, the round carries the tries it had; under the hub's own retries it isn't a failed round at all.
    if (handedOff) {
      // ... and when this handoff began, so a check failing while it waits isn't taken for one that failed before it.
      const { checkRerun, ...tries } = JSON.parse(retry.about);
      assert.deepEqual(tries, { head: code, github: 2, execution: 4 });
      assert.equal(checkRerun.head, code);
      assert.deepEqual(phases.at(-1), { phase: "retrying", detail: "checks" });
    }
    assert.notEqual(lastStatus("delivery")?.state, "failure");
  }
});

test("a check that fails while a handoff waits on it is the answer, not one to run again, on either entry", async (t) => {
  const started = Date.parse("2026-11-12T12:00:00Z");
  const checks = `repos/example/app/actions/workflows/check.yml/runs?head_sha=${code}&event=pull_request&per_page=100`;
  const check = { id: 13, head_sha: code, event: "pull_request", created_at: "2026-11-12T12:00:00Z", run_attempt: 1 };
  for (const handedOff of [false, true]) {
    startOver();
    reviewFinds([]);
    answers({
      ...delivering(openPr),
      [checks]: { workflow_runs: [{ ...check, status: "in_progress", updated_at: "2026-11-12T12:00:00Z" }] },
      "repos/example/app/actions/runs/13/jobs?filter=latest&per_page=100": {
        jobs: [{ name: "check", status: "in_progress", conclusion: null }],
      },
      edit: {},
    });
    let clockReads = 0;
    t.mock.method(Date, "now", () => started + (clockReads++ === 0 ? 0 : 31 * 60_000));
    const notify = join(root, "notify-ignored.mjs");
    writeFileSync(notify, `#!${process.execPath}\nfor await (const _ of process.stdin);\n`, { mode: 0o755 });
    const options = handedOff ? { notifyCommand: notify } : {};
    const first = readMessage(await run("example/app", about(8), true, options));
    t.mock.restoreAll();
    const [retry] = (first.receipt as any).later;
    // The round's clock reads 12:31 from its second look on, so the handoff began at 12:31 at the latest.
    assert.ok(JSON.parse(retry.about).checkRerun.began <= started + 31 * 60_000);

    // The check fails half a minute after the first round gave up waiting: during this handoff, so it is the answer.
    answers({
      ...delivering(openPr),
      [checks]: {
        workflow_runs: [{ ...check, status: "completed", conclusion: "failure", updated_at: "2026-11-12T12:31:30Z" }],
      },
      "repos/example/app/actions/runs/13/jobs?filter=latest&per_page=100": {
        jobs: [{ name: "check", status: "completed", conclusion: "failure" }],
      },
      edit: {},
    });
    t.mock.method(Date, "now", () => started + 32 * 60_000);
    const second = run("example/app", { ...about(8), timers: [retry] }, true, options);
    if (handedOff) assert.match(await second, /交付退回：完整检查没有通过/);
    else await assert.rejects(second, /完整检查没有通过/);
    t.mock.restoreAll();
    assert.doesNotMatch(readFileSync(calls, "utf8"), /rerun-failed-jobs/, handedOff ? "handed off" : "plain");
  }
});

test("a handoff that GitHub turned away at first still began when it was asked for", async (t) => {
  startOver();
  reviewFinds([]);
  const checks = `repos/example/app/actions/workflows/check.yml/runs?head_sha=${code}&event=pull_request&per_page=100`;
  const notify = join(root, "notify-ignored.mjs");
  writeFileSync(notify, `#!${process.execPath}\nfor await (const _ of process.stdin);\n`, { mode: 0o755 });
  // Asked at noon, and GitHub fails the very first look at the item, so the round comes back in a minute.
  answers({ "repos/example/app/issues/8": { fail: "gh: HTTP 502" } });
  t.mock.method(Date, "now", () => Date.parse("2026-11-12T12:00:00Z"));
  const asked = { events: [{ subject: "example/app#8", receivedAt: "2026-11-12T12:00:00.000Z" }] };
  const first = readMessage(await run("example/app", asked, true, { notifyCommand: notify }));
  t.mock.restoreAll();
  const [retry] = (first.receipt as any).later;

  // The check fails half a minute after the ask; the round the timer wakes holds only the timer's own, later event.
  answers({
    ...delivering(openPr),
    [checks]: {
      workflow_runs: [
        {
          id: 13,
          head_sha: code,
          event: "pull_request",
          status: "completed",
          conclusion: "failure",
          run_attempt: 1,
          created_at: "2026-11-12T11:50:00Z",
          updated_at: "2026-11-12T12:00:30Z",
        },
      ],
    },
    "repos/example/app/actions/runs/13/jobs?filter=latest&per_page=100": {
      jobs: [{ name: "check", status: "completed", conclusion: "failure" }],
    },
    edit: {},
  });
  t.mock.method(Date, "now", () => Date.parse("2026-11-12T12:01:00Z"));
  const woken = { events: [{ subject: "example/app#8", receivedAt: "2026-11-12T12:01:00.000Z" }], timers: [retry] };
  assert.match(await run("example/app", woken, true, { notifyCommand: notify }), /交付退回：完整检查没有通过/);
  t.mock.restoreAll();
  assert.doesNotMatch(readFileSync(calls, "utf8"), /rerun-failed-jobs/);
});

test("a round the hub retries after a refusal began when the delivery was asked for, so the same failure isn't run again", async (t) => {
  startOver();
  reviewFinds([]);
  answers({
    ...delivering(openPr),
    [`repos/example/app/actions/workflows/check.yml/runs?head_sha=${code}&event=pull_request&per_page=100`]: {
      workflow_runs: [
        {
          id: 13,
          head_sha: code,
          event: "pull_request",
          status: "completed",
          conclusion: "failure",
          run_attempt: 2,
          created_at: "2026-11-12T12:00:00Z",
          updated_at: "2026-11-12T12:10:00Z",
        },
      ],
    },
    "repos/example/app/actions/runs/13/jobs?filter=latest&per_page=100": {
      jobs: [{ name: "check", status: "completed", conclusion: "failure" }],
    },
  });
  // Asked at noon; the check failed at ten past, during this handoff; the hub tries the refused round again at half past.
  t.mock.method(Date, "now", () => Date.parse("2026-11-12T12:30:00Z"));
  const asked = { events: [{ subject: "example/app#8", receivedAt: "2026-11-12T12:00:00.000Z" }] };
  await assert.rejects(run("example/app", asked, true), /完整检查没有通过/);
  assert.doesNotMatch(readFileSync(calls, "utf8"), /rerun-failed-jobs/);
});

test("a check still stalled after a saved restart returns with its exact cause, marked to wait for its agent, without an error retry", async (t) => {
  startOver();
  reviewFinds([]);
  const reason = "已重新触发一次，必需检查仍未开始。请核对 GitHub Actions 和执行器的接单状态，恢复后重新交付。";
  answers({
    ...delivering(openPr),
    [`repos/example/app/actions/workflows/check.yml/runs?head_sha=${code}&event=pull_request&per_page=100`]: {
      workflow_runs: [
        { id: 12, head_sha: code, event: "pull_request", status: "queued", created_at: "2026-11-11T00:00:00Z" },
      ],
    },
    "repos/example/app/actions/runs/12/jobs?filter=latest&per_page=100": { jobs: [] },
    edit: {},
  });
  const notices = join(root, "stalled-notices.txt");
  const notify = join(root, "notify-stalled.mjs");
  writeFileSync(notices, "");
  writeFileSync(
    notify,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
let input = "";
for await (const chunk of process.stdin) input += chunk;
appendFileSync(${JSON.stringify(notices)}, input + "\\n");
`,
    { mode: 0o755 },
  );
  const started = Date.parse("2026-11-12T00:00:00Z");
  let clockReads = 0;
  // The old waiting path must time out immediately so this regression cannot sleep for half an hour.
  t.mock.method(Date, "now", () => started + (clockReads++ === 0 ? 0 : 31 * 60_000));
  const phases: string[] = [];
  const message = await run(
    "example/app",
    {
      ...about(8),
      timers: [
        { key: "delivery-retry", about: JSON.stringify({ head: code, github: 0, execution: 0, checkAfter: 11 }) },
      ],
    },
    true,
    {
      notifyCommand: notify,
      report: (phase) => {
        phases.push(phase);
      },
    },
  );
  assert.equal(message, `交付退回：${reason}`);
  assert.equal(lastStatus("delivery").state, "failure");
  assert.equal(lastStatus("delivery").description, reason);
  assert.equal(phases.at(-1), "returned");
  assert.ok(!phases.includes("retrying"));
  // Nobody is told yet: the agent that handed it over gets the half hour to take it up.
  assert.equal(readFileSync(notices, "utf8"), "");
  const called = readFileSync(calls, "utf8");
  assert.match(called, /api repos\/example\/app\/issues\/8\/labels --method POST/);
  assert.match(called, /issues\/8\/labels\/deliver --method DELETE/);
  assert.doesNotMatch(called, /pr ready/);
});

test("a return no agent took up reaches the owner after half an hour, once, merged or open, and never once closed unmerged", async (t) => {
  const notices = join(root, "late-notices.txt");
  const notify = join(root, "notify-late.mjs");
  writeFileSync(
    notify,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
let input = "";
for await (const chunk of process.stdin) input += chunk;
appendFileSync(${JSON.stringify(notices)}, input + "\\n");
`,
    { mode: 0o755 },
  );
  const reason = "审查清单已出，待负责人核实处理";
  const waiting = [{ name: "deliver-attended" }];
  const returned = (pr: object, id: number) => {
    startOver();
    writeFileSync(notices, "");
    const failed = { id, sha: code, context: "delivery", state: "failure", description: reason };
    writeFileSync(statuses, JSON.stringify({ ...failed, created_at: "2026-11-12T12:00:00Z" }) + "\n");
    answers({
      "repos/example/app/issues/8": { number: 8, labels: waiting, pull_request: {} },
      "repos/example/app/pulls/8": { ...openPr, title: "修登录页", labels: waiting, ...pr },
      edit: {},
    });
  };
  const at = (time: string) => t.mock.method(Date, "now", () => Date.parse(time));

  returned({}, 1);
  at("2026-11-12T12:29:00Z");
  assert.match(await run("example/app", about(8), true, { notifyCommand: notify }), /没事可做/);
  t.mock.restoreAll();
  assert.equal(readFileSync(notices, "utf8"), "");

  at("2026-11-12T12:31:00Z");
  assert.match(await run("example/app", about(8), true, { notifyCommand: notify }), /已转告/);
  t.mock.restoreAll();
  const sent = JSON.parse(readFileSync(notices, "utf8"));
  assert.match(
    sent.text,
    /^example\/app 的「修登录页」被上线流程退回半小时了，交它的 Agent 一直没回来处理，需要你安排人接手。\n/,
  );
  assert.ok(sent.text.includes(`退回原因：${reason}`));
  assert.match(readFileSync(calls, "utf8"), /issues\/8\/labels\/deliver-attended --method DELETE/);

  // Merged but its release failed: still someone's to pick up.
  returned({ state: "closed", merged_at: "2026-11-12T11:59:00Z" }, 2);
  at("2026-11-12T12:31:00Z");
  assert.match(await run("example/app", about(8), true, { notifyCommand: notify }), /已转告/);
  t.mock.restoreAll();
  assert.notEqual(JSON.parse(readFileSync(notices, "utf8")).key, sent.key);

  returned({ state: "closed" }, 3);
  at("2026-11-12T12:31:00Z");
  assert.match(await run("example/app", about(8), true, { notifyCommand: notify }), /没事可做/);
  t.mock.restoreAll();
  assert.equal(readFileSync(notices, "utf8"), "");
});
const dataLoss = [{ level: "高", title: "数据会丢", how: "每次保存都会", text: "先修复" }];

test("a failed round in between does not re-review an unanswered commit, and signing off 处理 lets the same commit proceed", async () => {
  startOver();
  reviewFinds(dataLoss);
  answers(delivering(openPr));
  const first = readMessage(await run("example/app", about(8), true));
  assert.equal((first.receipt as any).notice.length, 1);
  assert.equal(timesReviewed(), 1);
  // The settings can't be read this time, and the failure goes on the delivery status over what the review wrote there.
  answers({ ...delivering(openPr), [settingsPath]: { fail: "HTTP 502" } });
  await assert.rejects(() => run("example/app", about(8), true), /HTTP 502/);
  assert.doesNotMatch(lastStatus("delivery").description, /审查清单已出/);
  // An unanswered commit is still blocked until the lead writes 处理：, without running a second review.
  reviewFinds([]);
  answers(delivering(openPr));
  const third = await run("example/app", about(8), true).catch((error) => error.message);
  assert.equal(timesReviewed(), 1);
  assert.equal(lastStatus("my-review").state, "failure");
  assert.match(third, /第 1 条还没有写处理决定/);
  // Once the lead signs off 不采纳 with a reason on the same commit, no dummy commit or second review is required.
  const written = JSON.parse(readFileSync(bodies, "utf8"));
  const key = "repos/example/app/pulls/8";
  writeFileSync(
    bodies,
    JSON.stringify({ ...written, [key]: written[key].replace(/处理：$/m, "处理：不采纳，已核实是预期行为") }),
  );
  answers(delivering(openPr));
  const fourth = await run("example/app", about(8), true).catch((error) => error.message);
  assert.equal(timesReviewed(), 1);
  assert.doesNotMatch(String(fourth), /第 1 条|审查清单已出|恢复.*审查记录/);
  assert.match(readFileSync(calls, "utf8"), /actions\/workflows\/check\.yml\/runs/);
});
test("a low-risk finding alone is recorded for reference and does not pause delivery", async () => {
  startOver();
  reviewFinds([{ level: "低", title: "可以更好", how: "两个人同一秒改同一行时", text: "后写的盖掉先写的" }]);
  answers(delivering(openPr));
  const result = await run("example/app", about(8), true).catch((error) => error.message);
  assert.equal(timesReviewed(), 1);
  assert.doesNotMatch(String(result), /审查清单已出/);
  assert.match(JSON.parse(readFileSync(bodies, "utf8"))["repos/example/app/pulls/8"], /可以更好/);
  assert.notEqual(lastStatus("my-review")?.state, "failure");
});

const merged = { ...openPr, state: "closed", merged_at: "now", merge_commit_sha: code };
const failedShip = {
  ...delivering(merged),
  "repos/example/app/actions/workflows/ship.yml/runs?branch=main&event=push&per_page=100": {
    workflow_runs: [{ id: 1, head_sha: code, event: "push", status: "completed", conclusion: "failure" }],
  },
};
test("a failed release is a plain failure", async () => {
  startOver();
  answers(failedShip);
  await assert.rejects(() => run("example/app", about(8), true), /发布没有通过/);
  assert.equal(lastStatus("delivery").state, "failure");
  assert.equal(timesReviewed(), 0);
});

test("ETag 304 responses reuse cached bodies and merge lock serializes callers while reclaiming dead PIDs", async () => {
  const { parseIncludedHttp, readCached, writeCached } = await import("../plugins/delivery/etag.ts");
  const { createMergeLock } = await import("../plugins/delivery/merge-lock.ts");
  const cacheDir = join(root, "etag-cache");
  const http200 = parseIncludedHttp('HTTP/2.0 200 OK\r\nETag: "abc123"\r\n\r\n{"ok":true}');
  assert.equal(http200?.status, 200);
  assert.equal(http200?.headers.get("etag"), '"abc123"');
  writeCached("repos/example/app/pulls/1", http200!.headers.get("etag")!, http200!.body, cacheDir);
  assert.equal(readCached("repos/example/app/pulls/1", cacheDir)?.body, '{"ok":true}');
  assert.equal(parseIncludedHttp('{"plain":true}'), null);

  const lockRoot = join(root, "locks");
  const staleDir = join(lockRoot, "example--app.lock");
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(join(staleDir, "owner.json"), JSON.stringify({ pid: 99999999, at: Date.now() }));
  const lock = createMergeLock("example/app", lockRoot);
  const trace: string[] = [];
  await Promise.all([
    lock(async () => {
      trace.push("a:in");
      await new Promise((r) => setTimeout(r, 60));
      trace.push("a:out");
    }),
    lock(async () => {
      trace.push("b:in");
      trace.push("b:out");
    }),
  ]);
  assert.equal(trace[0].slice(0, 1), trace[1].slice(0, 1));
  assert.equal(trace[2].slice(0, 1), trace[3].slice(0, 1));
  assert.notEqual(trace[0].slice(0, 1), trace[2].slice(0, 1));
});

test("a merge lock owner cannot release a replacement lock", async () => {
  const { createMergeLock } = await import("../plugins/delivery/merge-lock.ts");
  const lockRoot = join(root, "replacement-lock");
  const lockDir = join(lockRoot, "example--app.lock");
  const ownerFile = join(lockDir, "owner.json");
  const lock = createMergeLock("example/app", lockRoot);

  await lock(async () => {
    const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
    assert.equal(typeof owner.token, "string");
    rmSync(lockDir, { recursive: true });
    mkdirSync(lockDir);
    writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: "replacement" }));
  });

  assert.equal(JSON.parse(readFileSync(ownerFile, "utf8")).token, "replacement");
  rmSync(lockDir, { recursive: true });
});

test("a merge lock held by a live process is not reclaimed after the old-owner timeout", async () => {
  const { createMergeLock } = await import("../plugins/delivery/merge-lock.ts");
  const lockRoot = join(root, "live-owner-lock");
  const lockDir = join(lockRoot, "example--app.lock");
  const ownerFile = join(lockDir, "owner.json");
  const lock = createMergeLock("example/app", lockRoot);

  let releaseFirst!: () => void;
  const first = lock(async () => {
    const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
    writeFileSync(ownerFile, JSON.stringify({ ...owner, at: Date.now() - 41 * 60_000 }));
    await new Promise<void>((done) => {
      releaseFirst = done;
    });
    return "first";
  });

  let secondEntered = false;
  await assert.rejects(
    () =>
      lock(
        async () => {
          secondEntered = true;
        },
        { deadline: Date.now() + 150 },
      ),
    /等待同仓库合并队列超时/,
  );
  assert.equal(secondEntered, false);
  assert.equal(JSON.parse(readFileSync(ownerFile, "utf8")).pid, process.pid);

  releaseFirst();
  assert.equal(await first, "first");
  assert.equal(existsSync(lockDir), false);

  // Left by a crash, its pid now another process's: a day on, it no longer holds up every merge.
  mkdirSync(lockDir);
  writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: Date.now() - 25 * 60 * 60_000, token: "gone" }));
  assert.equal(await lock(async () => "taken over", { deadline: Date.now() + 5000 }), "taken over");
});

test("waiters that find a dead owner's merge lock at the same moment still take it one at a time", async () => {
  const lockRoot = join(root, "contended-lock");
  const staleDir = join(lockRoot, "example--app.lock");
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(join(staleDir, "owner.json"), JSON.stringify({ pid: 99999999, at: Date.now() }));
  const trace = join(root, "contended-trace.txt");
  writeFileSync(trace, "");
  const waiter = join(root, "contended-waiter.mjs");
  writeFileSync(
    waiter,
    `import { appendFileSync } from "node:fs";
const [lib, lockRoot, trace, start] = process.argv.slice(2);
const { createMergeLock } = await import(lib);
const lock = createMergeLock("example/app", lockRoot);
while (Date.now() < Number(start)) {}
await lock(async () => {
  appendFileSync(trace, "in\\n");
  await new Promise((done) => setTimeout(done, 30));
  appendFileSync(trace, "out\\n");
});
`,
  );
  const lib = pathToFileURL(join(import.meta.dirname, "../plugins/delivery/merge-lock.ts")).href;
  const start = String(Date.now() + 1500);
  const exits = await Promise.all(
    Array.from(
      { length: 8 },
      () =>
        new Promise<number | null>((done) =>
          spawn(process.execPath, ["--disable-warning=ExperimentalWarning", waiter, lib, lockRoot, trace, start], {
            stdio: "inherit",
          }).on("exit", done),
        ),
    ),
  );
  assert.deepEqual(exits, Array(8).fill(0));
  assert.equal(readFileSync(trace, "utf8"), "in\nout\n".repeat(8));
});

test("github and pages handle real gh api exit code 1 with HTTP 304 Not Modified from cache", async () => {
  const cacheDir = join(root, "etag-304-exit1");
  answers({
    "repos/example/app/issues?state=open&labels=deliver&per_page=100": {
      raw: 'HTTP/2.0 200 OK\nEtag: W/"v1"\r\n\r\n[{"number":107}]',
    },
  });
  assert.deepEqual(pages("example/app", "issues?state=open&labels=deliver&per_page=100", cacheDir), [{ number: 107 }]);
  answers({
    "repos/example/app/issues?state=open&labels=deliver&per_page=100": {
      raw: 'HTTP/2.0 304 Not Modified\nEtag: "v1"\r\n\r\n',
      stderr: "gh: HTTP 304",
      exitCode: 1,
    },
  });
  assert.deepEqual(pages("example/app", "issues?state=open&labels=deliver&per_page=100", cacheDir), [{ number: 107 }]);
  assert.match(readFileSync(calls, "utf8"), /If-None-Match: W\/"v1"/);

  const api = github("example/app", cacheDir);
  answers({
    "repos/example/app/pulls/107": {
      raw: 'HTTP/2.0 200 OK\nEtag: "p1"\r\n\r\n{"number":107,"state":"open"}',
    },
  });
  assert.equal((await api("pulls/107")).number, 107);
  answers({
    "repos/example/app/pulls/107": {
      raw: "",
      stderr: "gh: HTTP 304",
      exitCode: 1,
    },
  });
  assert.equal((await api("pulls/107")).number, 107);
});

test("enableAuto falls back to direct squash merge when GitHub GraphQL reports unstable or clean status", async () => {
  answers({
    merge: { fail: "GraphQL: Pull request Pull request is in unstable status (enablePullRequestAutoMerge)" },
    "repos/example/app/pulls/8/merge": { merged: true },
  });
  const io = ioIn("unstable-auto", { autoMerge: true });
  await io.enableAuto!(openPr);
  const called = readFileSync(calls, "utf8");
  assert.match(called, /pr merge 8 --repo example\/app --auto --squash/);
  assert.match(called, /api repos\/example\/app\/pulls\/8\/merge --method PUT/);
});

test("resolveConflicts merges main into a pseudo-conflicted head branch and pushes the resolution", async () => {
  // 独立的本地远端：main 与 head 各自往同一清单追加条目（伪冲突），head 还改了一个 main 没碰的文件。
  const remoteDir = join(root, "resolve-remote");
  const resolveConfig = join(root, "resolve-gitconfig");
  writeFileSync(
    resolveConfig,
    `[url "file://${remoteDir}"]\n\tinsteadOf = https://github.com/example/app.git\n[user]\n\tname = t\n\temail = t@t\n`,
  );
  mkdirSync(join(remoteDir, "scripts"), { recursive: true });
  const rgit = (...args: string[]) =>
    execFileSync("git", args, { cwd: remoteDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  rgit("init", "-q", "-b", "main");
  writeFileSync(join(remoteDir, "scripts", "run-tests.sh"), '#!/usr/bin/env bash\nTESTS="base-test"\n');
  writeFileSync(join(remoteDir, "docs.md"), "doc\n");
  rgit("add", "-A");
  rgit("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  // main 侧：清单追加 main-added，docs.md 也改（main 独有的非冲突改动，必须保留）。
  writeFileSync(join(remoteDir, "scripts", "run-tests.sh"), '#!/usr/bin/env bash\nTESTS="base-test main-added"\n');
  writeFileSync(join(remoteDir, "docs.md"), "main-doc\n");
  rgit("commit", "-aqm", "main advances");
  const mainSha = rgit("rev-parse", "HEAD");
  // head 侧：从 base 拉出，清单追加 head-added，并新增一个 main 没碰的文件（head 独有改动，必须保留）。
  rgit("checkout", "-qb", "head", "HEAD~1");
  writeFileSync(join(remoteDir, "scripts", "run-tests.sh"), '#!/usr/bin/env bash\nTESTS="base-test head-added"\n');
  writeFileSync(join(remoteDir, "newfile.txt"), "head-only\n");
  rgit("add", "-A");
  rgit("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "head side");
  const headSha = rgit("rev-parse", "HEAD");
  rgit("checkout", "-q", "main");

  // 用指向上面远端的 gitconfig 跑 resolveConflicts：fetch/push 都走 insteadOf 落到本地目录。
  const savedConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = resolveConfig;
  try {
    const folder = join(root, "resolve-io");
    mkdirSync(folder);
    const io = createIO("example/app", folder);
    const merged = await io.resolveConflicts!(mainSha, headSha, "head", [
      {
        path: "scripts/run-tests.sh",
        kind: "append",
        merged: '#!/usr/bin/env bash\nTESTS="base-test main-added head-added"\n',
        added: ["head-added"],
      },
    ]);
    // 合并提交推到了 head 分支：远端的 head 分支现在指向合并提交。
    assert.equal(rgit("rev-parse", "head"), merged);
    // 合并提交的双亲是 [main, head]。
    const parents = rgit("rev-parse", `${merged}^@`).split("\n");
    assert.deepEqual(parents.sort(), [headSha, mainSha].sort());
    // 清单文件是并集（双方的新增都在）。
    const tests = rgit("show", `${merged}:scripts/run-tests.sh`);
    assert.match(tests, /base-test main-added head-added/);
    // main 独有的非冲突改动保留。
    assert.equal(rgit("show", `${merged}:docs.md`), "main-doc");
    // head 独有的改动保留。
    assert.equal(rgit("show", `${merged}:newfile.txt`), "head-only");
    // main 和 head 都是合并提交的祖先（GitHub 据此认为冲突已解决）。
    rgit("merge-base", "--is-ancestor", mainSha, merged);
    rgit("merge-base", "--is-ancestor", headSha, merged);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = savedConfig;
  }
});
