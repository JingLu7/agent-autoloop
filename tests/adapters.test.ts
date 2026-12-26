// What's different about each agent. Failure cases: a level of access maps to the wrong flag, full access is given unasked,
// a retry starts a new conversation instead of going on, an error or a turn that never finished counts as an answer, the
// reason a run failed starts half way through a character when the CLI printed more than 300 units, a reconnect Codex
// announced and got over before its turn finished fails the finished run, a program's warning is taken
// for its answer, a finished Claude run printed as one JSON array is read as a failure, the
// session isn't picked out, a command line's placeholder isn't filled in, or a background Codex run assumes it inherited
// an application's browser connection. A turn that got going and then broke, or was killed before it finished, doesn't
// say it started, so the worker runs its prompt again; one that never got going says it did, so the worker doesn't start a
// new session for it; what Claude said before a background task ended is taken for its answer, or starts the wait for a
// turn that won't exit; the raw messages of a broken Claude run become the reason it failed. A receipt an Agent wrote
// and then lost because a background task called it back for another turn is dropped, so the card it asked for never
// exists and the work looks untouched; or, carried along, it replaces one a later turn wrote wrongly, so a cancelled
// review comes back. Claude's tokens leave out what it read from its cache while the others' count it, so the same
// work reads as a fraction of Codex's. A line of output that's JSON
// but no message, like `null`, stops a plugin reading anything. A command line's placeholder pass rewrites the prompt
// itself — a `{cwd}` or a `$&` the person wrote arrives as the folder or as `{prompt}` — so the program is asked
// something other than what the event said. A built-in agent starts the program it finds, not the one its rules name,
// so a wrapper that sends Claude Code to another service is never run. A service tier the rules name for Codex never
// reaches its command line, so the run takes whatever tier the machine's own Codex config has that day. A program
// missing for a moment, as while an update reinstalls it, stays missing until the worker restarts, and keeps handing out
// a path it found after an update deleted that program. The Codex the desktop app installs is missed once an update
// leaves PATH naming the folder it deleted, and a lookup that runs while that update empties the folder throws the
// lookup out instead of skipping the folder. An app that runs codex from inside its Microsoft Store package stops
// copying it out, so the last copy it left behind is started as the newest: a codex a month old that doesn't know the
// model the machine's config names. A program a terminal finds only because ~/.zshrc or ~/.bashrc puts its folder on
// PATH is missing for a worker launchd or systemd started.
// Claude at its usage limit doesn't say when it resets, so the hub keeps handing it rounds that fail within seconds.
// Codex at its usage limit says when it resets only in words, so the hub retries it for days and then gives the work up.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setup } from "./helpers.ts";
import { readMessage, resultFrom } from "../worker/contract.ts";

process.env.PATH = `/nonexistent:${process.env.PATH}`;
const { findProgram } = await import("../worker/agents.ts");
// Command construction must also run on CI machines without Codex installed.
const shell = process.env.SHELL;
const primed = setup("adapters");
const lookup = join(primed, "lookup.sh");
// A program a path names has to be there: the worker looks a cached one up again once the file it named is gone.
const installed = join(primed, "codex");
writeFileSync(installed, "", { mode: 0o755 });
writeFileSync(lookup, `#!/bin/sh\nprintf "%s\\n" '${installed}'\n`, { mode: 0o755 });
process.env.SHELL = lookup;
findProgram("codex");
if (shell === undefined) delete process.env.SHELL;
else process.env.SHELL = shell;
type Adapter = import("../worker/agents.ts").Adapter;
const claude: Adapter = (await import("../plugins/claude/agent.ts")).default;
const codex: Adapter = (await import("../plugins/codex/agent.ts")).default;
const { inTheApp } = await import("../plugins/codex/agent.ts");
const command: Adapter = (await import("../plugins/command/agent.ts")).default;
const dsh: Adapter = (await import("../plugins/dsh/agent.ts")).default;
const zcode: Adapter = (await import("../plugins/zcode/agent.ts")).default;

const turn = {
  prompt: "做这件事",
  session: "new-id",
  resume: null,
  cwd: "/x",
  access: "edit" as const,
  contextFile: "/ctx.json",
  folder: "/run",
};
const has = (argv: string[], ...parts: string[]) => {
  const at = argv.indexOf(parts[0]);
  return at >= 0 && parts.every((part, i) => argv[at + i] === part);
};

// The program itself is looked up once: these only care about what follows it.
const stubbed = (adapter: Adapter, t: object) => {
  try {
    return adapter.command({ ...turn, ...t });
  } catch {
    return null;
  }
};

test("a built-in agent starts the program its rules name, with its own arguments after it", () => {
  for (const adapter of [claude, codex, dsh, zcode]) {
    const argv = adapter.command({ ...turn, program: "/opt/bin/via-gateway" });
    assert.equal(argv[0], "/opt/bin/via-gateway");
    assert.ok(argv.includes("做这件事") || argv.some((part) => part.includes("做这件事")), "the prompt still goes in");
  }
});

test("Claude Code: access, new and going on, model", { skip: !stubbed(claude, {}) }, () => {
  const argv = stubbed(claude, {})!;
  assert.ok(has(argv, "-p", "做这件事"));
  assert.ok(has(argv, "--session-id", "new-id"));
  assert.ok(has(argv, "--permission-mode", "acceptEdits"));
  // It has to print as it goes: run as "json" it prints nothing until the end, and one cut short leaves no trace.
  assert.ok(has(argv, "--output-format", "stream-json"));
  assert.ok(argv.includes("--verbose"), "Claude Code refuses stream-json in print mode without it");
  assert.ok(!argv.includes("--model"));
  assert.ok(has(stubbed(claude, { access: "read" })!, "--permission-mode", "plan"));
  assert.ok(has(stubbed(claude, { access: "full" })!, "--permission-mode", "bypassPermissions"));
  const again = stubbed(claude, { resume: "old-id", model: "m", effort: "high" })!;
  assert.ok(has(again, "--resume", "old-id"));
  assert.ok(!again.includes("--session-id"));
  assert.ok(has(again, "--model", "m"));
  assert.ok(has(again, "--effort", "high"));
});

test("Claude Code: reading its result", () => {
  const line = (over: object) =>
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "好了",
      session_id: "s",
      total_cost_usd: 0.5,
      usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 },
      ...over,
    });
  assert.deepEqual(claude.read(`noise\n${line({})}\n`, 0, ""), {
    text: "好了",
    session: "s",
    usage: { input: 16, output: 2, cached: 5 },
    sessionUsage: { cost: 0.5 },
    finished: true,
  });
  assert.match(
    claude.read(line({ is_error: true, result: "Failed to authenticate\nmore" }), 1, "").error!,
    /^Failed to authenticate$/,
  );
  assert.equal(claude.read(line({ is_error: true, result: "x" }), 1, "").session, "s");
  assert.equal(claude.read(line({ subtype: "error_max_turns", result: undefined }), 1, "").error, "error_max_turns");
  // With verbose on, Claude Code prints every message as one JSON array on a single line.
  const array = `[{"type":"system","subtype":"init"},{"type":"assistant"},${line({})}]\n`;
  assert.equal(claude.read(array, 0, "").text, "好了");
  assert.deepEqual(claude.read("", null, ""), {}, "still going");
  assert.equal(claude.read("", 1, "boom").error, "boom");
  assert.equal(claude.read("", 0, "").error, "没留下结果");
  assert.equal(claude.link!("s"), "claude://resume?session=s");
});

// What `claude -p --output-format stream-json --verbose` really prints, cut down to what's read.
const stream = (...messages: object[]) => `${messages.map((message) => JSON.stringify(message)).join("\n")}\n`;
const init = { type: "system", subtype: "init", session_id: "s" };
const hook = { type: "system", subtype: "hook_started", session_id: "s" };
const thinking = { type: "assistant", session_id: "s", message: { content: [{ type: "thinking" }] } };
const tool = { type: "assistant", session_id: "s", message: { content: [{ type: "tool_use", name: "Bash" }] } };
const toolResult = { type: "user", session_id: "s", message: { content: [{ type: "tool_result", content: "机密" }] } };
const said = (result: string, num_turns = 1) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result,
  num_turns,
  session_id: "s",
});
const tasks = (...running: string[]) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: running.map((task_id) => ({ task_id, task_type: "local_bash" })),
  session_id: "s",
});

test("Claude Code: a turn that got going says so, however it ended", () => {
  const cut = stream(hook, init, tool, toolResult);
  assert.deepEqual(claude.read(cut, null, ""), { session: "s", started: true }, "still going, or vanished");
  const killed = claude.read(cut, 143, "");
  assert.equal(killed.session, "s");
  assert.equal(killed.started, true);
  assert.equal(killed.error, "没留下结果");
  assert.equal(claude.read(stream(init), null, "").started, true, "it has the prompt, in a conversation that's there");
  const failed = { ...said("API Error: 500"), is_error: true };
  assert.equal(claude.read(stream(init, thinking, failed), 1, "").started, true);
  assert.equal(claude.read(stream(failed), 1, "").started, true, "only the last line, it took a turn");
  assert.equal(claude.read(stream(init, tool, said("好了", 2)), 0, "").text, "好了");
});

test("Claude Code: a resume that never got going doesn't say it started, and says why", () => {
  const missing = {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    num_turns: 0,
    session_id: "old",
    errors: ["No conversation found with session ID: old"],
  };
  const reading = claude.read(stream(missing), 1, "No conversation found with session ID: old");
  assert.equal(reading.started, undefined);
  assert.equal(reading.error, "No conversation found with session ID: old");
  assert.equal(claude.read("", 1, "No conversation found").started, undefined, "printed as json: nothing on stdout");
  assert.equal(claude.read(stream(hook), 1, "boom").started, undefined, "a hook runs before it has the prompt");
  assert.deepEqual(claude.read(stream(hook), null, ""), { session: "s" });
});

test("Claude Code: at its usage limit it says when that resets", () => {
  // Cut down from a real 2.1.318 run on 2026-11-06.
  const limit = {
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", resetsAt: 1793944200, rateLimitType: "five_hour" },
    session_id: "s",
  };
  const words = "You've hit your 5-hour limit · resets 1:50pm (Asia/Shanghai)";
  const refused = { ...said(words), is_error: true, api_error: "usage_limit_reached", api_error_status: 429 };
  const reading = claude.read(stream(init, limit, refused), 1, "");
  assert.deepEqual([reading.error, reading.limitedUntil], [words, "2026-11-06T05:50:00.000Z"]);
  const unsaid = Date.parse(claude.read(stream(init, refused), 1, "").limitedUntil!) - Date.now();
  assert.ok(unsaid > 59 * 60_000 && unsaid <= 60 * 60_000, "no time given: an hour");
  const other = claude.read(stream(init, { ...said("API Error: 500"), is_error: true }), 1, "");
  assert.equal(other.limitedUntil, undefined, "any other error is retried as before");
});

test("Claude Code: the raw messages of a broken run aren't the reason it failed", () => {
  assert.equal(claude.read(stream(init, tool, toolResult), 1, "连接断了").error, "连接断了");
  assert.doesNotMatch(claude.read(stream(init, tool, toolResult), 1, "").error!, /机密|tool_result/);
  assert.equal(
    claude.read("Invalid API key\n", 1, "").error,
    "Invalid API key",
    "its complaint on stdout still counts",
  );
});

test("Claude Code: what it said before a background task ended isn't its answer", () => {
  const waiting = stream(init, tool, tasks("t1"), toolResult, said("已启动", 2));
  assert.deepEqual(claude.read(waiting, null, ""), { session: "s", started: true }, "still going, so not over");
  assert.equal(claude.read(waiting, 137, "").text, undefined, "killed while waiting: it never got to its answer");
  assert.equal(claude.read(waiting, 137, "").error, "没留下结果");
  assert.equal(claude.read(waiting, 0, "").text, "已启动", "it ended by itself: that was its last word");
  const ended = stream(init, tool, tasks("t1"), toolResult, said("已启动", 2), tasks());
  assert.equal(claude.read(ended, null, "").finished, true, "nothing left to come back for");
  assert.equal(claude.read(ended, null, "").text, "已启动");
  for (const next of [init, thinking, toolResult]) {
    const going = stream(init, tool, tasks("t1"), toolResult, said("已启动", 2), tasks(), next);
    assert.deepEqual(claude.read(going, null, ""), { session: "s", started: true }, "a later turn is going");
    assert.equal(claude.read(going, 1, "").error, "没留下结果", "and it broke");
  }
  const done = stream(init, tool, tasks("t1"), said("已启动", 2), tasks(), init, thinking, said("结束了"));
  assert.equal(claude.read(done, null, "").finished, true);
  assert.equal(claude.read(done, 0, "").text, "结束了");
});

test("Claude Code: a receipt it wrote isn't lost when a background task calls it back", () => {
  const block = (receipt: object) => "```agent-autoloop\n" + JSON.stringify(receipt) + "\n```";
  const ask = { title: "要不要修", text: "这个缺陷要不要修", options: ["修", "不修"], recommend: 0, key: "k" };
  // The task ends after the answer, so Claude Code is called back for another turn that says nothing about the ask.
  const called = stream(
    init,
    tool,
    tasks("t1"),
    toolResult,
    said(`查清楚了，等你决定。\n\n${block({ ask: [ask] })}`, 30),
    tasks(),
    init,
    tool,
    said("没事可做：已经发过卡了"),
  );
  const read = claude.read(called, 0, "");
  assert.ok(read.text!.startsWith("没事可做：已经发过卡了"), "the last turn's word is still the answer");
  const handed = resultFrom(readMessage(read.text!), {});
  assert.equal(handed.problem, undefined, "and it is handed in as a receipt the hub can read");
  assert.deepEqual(handed.result.ask, [ask]);
  assert.equal(handed.result.outcome, "nothing", "the last turn's own words decide the outcome");
  // Called back more than once, the latest receipt it wrote is the one that still counts.
  const twice = stream(
    init,
    said(`第一次\n\n${block({ notice: [{ title: "旧的", text: "旧的通知" }] })}`),
    init,
    said(`第二次\n\n${block({ notice: [{ title: "新的", text: "新的通知" }] })}`),
    init,
    said("没事可做：都发过了"),
  );
  const notices = (text: string) => readMessage(text).receipt?.notice as { title: string; text: string }[] | undefined;
  assert.equal(notices(claude.read(twice, 0, "").text!)?.[0].title, "新的");
  // Its own receipt is not replaced by an older one, and with none before it nothing is invented.
  const own = stream(
    init,
    said(`先说一句\n\n${block({ notice: [{ title: "旧的", text: "旧的通知" }] })}`),
    init,
    said(`最后\n\n${block({ later: [{ key: "c", at: "2026-11-08T09:00:00+08:00", about: "复查" }] })}`),
  );
  const kept = readMessage(claude.read(own, 0, "").text!).receipt as {
    notice?: unknown;
    later?: { key: string }[];
  };
  assert.equal(kept.later?.[0].key, "c", "it keeps the receipt of its own last turn");
  assert.equal(kept.notice, undefined, "and no older one is added beside it");
  assert.equal(claude.read(stream(init, said("先说一句"), init, said("最后一句")), 0, "").text, "最后一句");
  // A last turn that wrote a receipt wrongly is asked to write it again, not handed an older one in its place.
  const earlier = said(
    `先说一句\n\n${block({ later: [{ key: "c", at: "2026-11-08T09:00:00+08:00", about: "复查" }] })}`,
  );
  const mislabelled = "最后\n\n```json\n" + JSON.stringify({ later: [{ key: "c", cancel: true }] }) + "\n```";
  const unclosed = "最后\n\n```agent-autoloop\n" + JSON.stringify({ later: [{ key: "c", cancel: true }] }) + "```";
  for (const last of [mislabelled, unclosed]) {
    const message = readMessage(claude.read(stream(init, earlier, init, said(last)), 0, "").text!);
    assert.equal(message.receipt, undefined, "the older receipt stands in for the one it got wrong");
    assert.ok(message.problem, "and it isn't asked to write its own again");
    // One more callback without a receipt must still leave that cancellation for repair.
    const again = stream(init, earlier, init, said(last), init, said("没事可做：已取消"));
    const handed = resultFrom(readMessage(claude.read(again, 0, "").text!), {});
    assert.equal(handed.problem, message.problem, "the broken cancellation was lost on the next callback");
    assert.equal(handed.result.later, undefined);
    assert.equal(handed.result.summary, "已取消");
  }
  // A single turn can both schedule a check and start cancelling it before the callback.
  const corrected = stream(init, said(earlier.result + "\n" + unclosed), init, said("done"));
  const correction = resultFrom(readMessage(claude.read(corrected, 0, "").text!), {});
  assert.match(correction.problem ?? "", /没有结尾/);
  assert.deepEqual(correction.result, { outcome: "done", summary: "done" });
  const ordinary = stream(init, earlier, init, said('状态\n```json\n{"count":1}\n```'), init, said("完成"));
  assert.deepEqual(readMessage(claude.read(ordinary, 0, "").text!).receipt, readMessage(earlier.result).receipt);
});

test("Claude Code: a mislabelled completion cannot bring back an earlier ask when a receipt is required", () => {
  const ask = { title: "要不要修", text: "这个缺陷要不要修", options: ["修", "不修"], recommend: 0, key: "k" };
  const earlier = said("待决定\n```agent-autoloop\n" + JSON.stringify({ ask: [ask] }) + "\n```");
  const mislabelled = said('已完成\n```json\n{"done":true}\n```');
  for (const output of [
    stream(init, earlier, init, mislabelled),
    stream(init, earlier, init, mislabelled, init, said("已核对")),
  ]) {
    const message = readMessage(claude.read(output, 0, "", true).text!, true);
    assert.match(message.problem ?? "", /agent-autoloop/);
    assert.equal(message.receipt, undefined);
    assert.deepEqual(readMessage(claude.read(output, 0, "").text!).receipt, { ask: [ask] });
  }
  const ordinary = stream(init, earlier, init, said('已核对\n```json\n{"count":1}\n```'));
  assert.deepEqual(readMessage(claude.read(ordinary, 0, "", true).text!, true).receipt, { ask: [ask] });
});

test("Codex: access, new and going on", { skip: !stubbed(codex, {}) }, () => {
  const argv = stubbed(codex, {})!;
  assert.deepEqual(argv.slice(1, 4), ["exec", "--json", "--skip-git-repo-check"]);
  assert.ok(argv.at(-1)!.endsWith("做这件事"));
  assert.ok(argv.includes('sandbox_mode="workspace-write"'));
  assert.ok(argv.includes('approval_policy="never"'));
  assert.ok(stubbed(codex, { access: "read" })!.includes('sandbox_mode="read-only"'));
  assert.ok(stubbed(codex, { access: "full" })!.includes('sandbox_mode="danger-full-access"'));
  const again = stubbed(codex, { resume: "thread-1", model: "m", effort: "xhigh", tier: "priority" })!;
  assert.deepEqual(again.slice(1, 3), ["exec", "resume"]);
  assert.equal(again.at(-2), "thread-1");
  assert.equal(again.at(-1), argv.at(-1));
  assert.ok(has(again, "-m", "m"));
  assert.ok(again.includes('model_reasoning_effort="xhigh"'));
  assert.ok(again.includes('service_tier="priority"'));
  assert.ok(stubbed(codex, { tier: "priority" })!.includes('service_tier="priority"'), "a new run gets it too");
  assert.ok(!argv.some((part) => part.startsWith("service_tier")), "left to Codex's own config unless the rules say");
});

test("Codex: new and resumed runs use only browser access configured for the background task", () => {
  for (const resume of [null, "thread-1"]) {
    const prompt = codex.command({ ...turn, resume }).at(-1)!;
    assert.match(prompt, /后台 codex exec/);
    assert.match(prompt, /本轮实际可用的浏览器工具/);
    assert.match(prompt, /规则或 Skill.*浏览器入口/);
    assert.match(prompt, /桌面应用.*浏览器连接/);
    assert.match(prompt, /业务.*回执.*本轮/);
    assert.ok(prompt.endsWith(turn.prompt));
    assert.doesNotMatch(prompt, /~\/\.local\/bin\/|\/Users\//);
  }
});

test("Codex: only a finished turn's last message is its answer", () => {
  const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
  const started = { type: "thread.started", thread_id: "t" };
  const warning = { type: "item.completed", item: { type: "error", message: "under development" } };
  const said = (text: string) => ({ type: "item.completed", item: { type: "agent_message", text } });
  const ended = { type: "turn.completed", usage: { input_tokens: 9, cached_input_tokens: 3, output_tokens: 1 } };
  assert.deepEqual(codex.read(lines(started, warning, said("中途"), said("好了"), ended), 0, ""), {
    session: "t",
    text: "好了",
    finished: true,
    sessionUsage: { input: 9, output: 1, cached: 3 },
  });
  // A reconnect Codex announced and then got over (it fell back to another transport and carried on) is not how the
  // turn ended: twelve finished runs with receipts were thrown away and redone over one of these.
  const reconnect = { type: "error", message: "Reconnecting... 5/5 (request timed out)" };
  assert.deepEqual(codex.read(lines(started, reconnect, said("好了"), ended), 0, ""), {
    session: "t",
    text: "好了",
    finished: true,
    sessionUsage: { input: 9, output: 1, cached: 3 },
  });
  assert.deepEqual(
    codex.read(lines(started, said("中途")), null, ""),
    { session: "t" },
    "still going: only the session so far",
  );
  assert.equal(codex.read(lines(started, said("中途")), 1, "").error, "Codex 没有完成并留下实际结果");
  assert.equal(
    codex.read(lines(started, ended), 0, "").error,
    "Codex 没有完成并留下实际结果",
    "finished with nothing to say",
  );
  assert.deepEqual(codex.read(lines(started, { type: "turn.failed", error: { message: "额度用完了" } }), 1, ""), {
    session: "t",
    finished: true,
    error: "额度用完了",
  });
  assert.equal(codex.read("", 1, "cannot resume: active writer").error, "cannot resume: active writer");
  assert.equal(codex.link!("t"), "codex://threads/t");
});

test("Codex: at its usage limit it says when that resets", () => {
  // Cut down from a real codex-cli 0.172.0 run on 2026-12-06. It writes the time in the machine's own zone, and only the
  // time when that is today.
  const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
  const refused = (when: string) => {
    const message = `You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again ${when}`;
    const thread = { type: "thread.started", thread_id: "t" };
    return lines(
      thread,
      { type: "turn.started" },
      { type: "error", message },
      { type: "turn.failed", error: { message } },
    );
  };
  const reading = codex.read(refused("at Dec 10th, 2026 1:26 AM."), 1, "");
  assert.match(reading.error!, /usage limit/);
  assert.equal(reading.limitedUntil, new Date(2026, 11, 10, 1, 26).toISOString());
  const tonight = new Date();
  tonight.setHours(23, 59, 0, 0);
  assert.equal(codex.read(refused("at 11:59 PM."), 1, "").limitedUntil, tonight.toISOString());
  const unsaid = Date.parse(codex.read(refused("later."), 1, "").limitedUntil!) - Date.now();
  assert.ok(unsaid > 59 * 60_000 && unsaid <= 60 * 60_000, "no time given: an hour");
  const other = codex.read(lines({ type: "turn.failed", error: { message: "额度用完了" } }), 1, "");
  assert.equal(other.limitedUntil, undefined, "any other error is retried as before");
  // Only Codex's own failure says so: the agent's words in a turn that then failed can't hold the agent back.
  const said = codex.read(
    lines(
      { type: "thread.started", thread_id: "t" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { type: "agent_message", text: "You’ve hit your usage limit. Try again at Dec 14th, 2026 1:26 AM." },
      },
      { type: "turn.failed", error: { message: "stream disconnected" } },
    ),
    1,
    "",
  );
  assert.equal(said.limitedUntil, undefined, "what the agent wrote is not Codex saying it");
});

test("Codex: the plans whose limit says Try again at are read too, and a time already gone by stays gone by", (t) => {
  // Enterprise and Edu, and a plan Codex doesn't know, start the sentence there instead of after "or" (codex-rs
  // protocol/src/error.rs, retry_suffix). Codex gives only the time when the reset falls on its own today, so a time
  // already past when the worker reads it, as after the Mac slept through it, is a limit that is over, not tomorrow's.
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 13, 14, 0) });
  const until = (when: string) => {
    const message = `You’ve hit your usage limit. Try again ${when}`;
    const events = [
      { type: "thread.started", thread_id: "t" },
      { type: "turn.failed", error: { message } },
    ];
    return codex.read(events.map((event) => JSON.stringify(event)).join("\n"), 1, "").limitedUntil;
  };
  assert.equal(until("at Dec 14th, 2026 1:26 AM."), new Date(2026, 11, 14, 1, 26).toISOString());
  assert.equal(until("at 3:05 PM."), new Date(2026, 11, 13, 15, 5).toISOString());
  assert.equal(
    until("at 1:26 PM."),
    new Date(2026, 11, 13, 13, 26).toISOString(),
    "past: the hub tries again as usual",
  );
  assert.equal(until("later."), new Date(2026, 11, 13, 15, 0).toISOString(), "no time given: an hour");
});

test("Codex: a turn that got going says so, however it ended; one that never did doesn't", () => {
  const lines = (...events: object[]) => events.map((event) => JSON.stringify(event)).join("\n");
  const thread = { type: "thread.started", thread_id: "t" };
  const warning = { type: "item.completed", item: { type: "error", message: "under development" } };
  const turn = { type: "turn.started" };
  const running = { type: "item.started", item: { type: "command_execution" } };
  const cut = lines(thread, warning, turn, running);
  assert.deepEqual(codex.read(cut, null, ""), { session: "t", started: true }, "still going, or vanished");
  assert.deepEqual(codex.read(cut, 143, ""), {
    session: "t",
    started: true,
    error: "Codex 没有完成并留下实际结果",
  });
  assert.equal(codex.read(lines(thread, turn, { type: "turn.failed" }), 1, "").started, true);
  assert.equal(codex.read(lines(thread, warning), 1, "boom").started, undefined, "a warning isn't the turn");
  const missing = "Error: thread/resume: thread/resume failed: no rollout found for thread id x (code -32600)";
  assert.equal(codex.read("", 1, missing).started, undefined);
  assert.equal(codex.read("", 1, "cannot resume: active writer").started, undefined);
});

test("a plain command: placeholders filled in, stdout is its last message, a bad exit code is a failure", () => {
  const argv = command.command({
    ...turn,
    model: "m",
    command: ["tool", "--model={model}", "-p", "{prompt}", "--ctx", "{context}"],
  });
  assert.deepEqual(argv, ["tool", "--model=m", "-p", "做这件事", "--ctx", "/ctx.json"]);
  assert.deepEqual(command.read("好了\n", 0, ""), { text: "好了\n" });
  assert.deepEqual(command.read("中途", null, ""), {});
  assert.match(command.read("", 3, "boom").error!, /退出码 3：boom/);
  // Its output is kept from the end, so the window can begin half way through a character; a lone half can't be stored or
  // printed, and the hub holds this string in `runs.error` for `status` to read.
  const half = command.read("", 3, `😀${"x".repeat(299)}`).error!;
  assert.ok(half.isWellFormed(), half);
  assert.equal(half, `退出码 3：${"x".repeat(299)}`);
  assert.equal(command.link, undefined, "it has no session to go on in");
});

test("a plain command's prompt reaches the program as it was written, whatever it contains", () => {
  // The prompt is what someone asked for; the placeholders belong to the command line, not to the words put in it.
  const written = [
    "把 {cwd} 这个词原样打印出来",
    "价格是 $& 元",
    "路径 $` 和 $' 也要留下",
    "{context} 和 {prompt} 都是字面",
  ];
  for (const prompt of written) {
    const argv = command.command({ ...turn, prompt, command: ["tool", "-p", "{prompt}"] });
    assert.deepEqual(argv, ["tool", "-p", prompt], `${prompt} 传到程序时被改写了`);
  }
  // The command line itself still fills in, and one that names the prompt twice gets it twice.
  const both = command.command({ ...turn, model: "m", command: ["tool", "{prompt}", "{model}"] });
  assert.deepEqual(both, ["tool", "做这件事", "m"]);
});

test("a program that isn't there says so", () => {
  assert.throws(() => findProgram("surely-not-installed-anywhere"), /找不到 surely-not-installed-anywhere/);
});

test("a program on the PATH a terminal's shell sets up is found", { skip: process.platform === "win32" }, () => {
  const folder = setup("adapters-terminal");
  const program = join(folder, "terminal-agent");
  writeFileSync(program, "", { mode: 0o755 });
  // Like zsh: a login shell that isn't interactive skips ~/.zshrc, and an interactive one may print before the PATH.
  const terminal = join(folder, "shell.sh");
  writeFileSync(
    terminal,
    `#!/bin/sh\n[ "$1 $2" = "+m -ic" ] || exit 1\nprintf '%s\\n' 'Welcome back' "/nonexistent:${folder}"\n`,
    {
      mode: 0o755,
    },
  );
  const shell = process.env.SHELL;
  process.env.SHELL = terminal;
  try {
    assert.equal(findProgram("terminal-agent"), program);
  } finally {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
  }
});

test("a program missing at one lookup is found at the next once it's back", () => {
  const program = join(setup("adapters-reinstall"), "reinstalled-agent");
  assert.throws(() => findProgram("reinstalled-agent", () => [program]), /找不到 reinstalled-agent/);
  writeFileSync(program, "", { mode: 0o755 });
  assert.equal(
    findProgram("reinstalled-agent", () => [program]),
    program,
  );
});

test("a program the app moved is found where it keeps it now, newest first", () => {
  const local = setup("adapters-codex-app");
  const root = join(local, "OpenAI", "Codex", "bin");
  const yesterday = join(root, "5b4923dff14fbe66");
  const today = join(root, "89cd6612adc9c8d8");
  const helpersOnly = join(root, "6b3391ee968b4b80");
  for (const folder of [yesterday, today, helpersOnly]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(yesterday, "codex.exe"), "");
  writeFileSync(join(today, "codex.exe"), "");
  // The app keeps its other programs in these folders too, and a folder without codex.exe isn't where codex is: the
  // same as one an update took codex.exe out of after the list was read, which is left out rather than thrown.
  writeFileSync(join(helpersOnly, "rg.exe"), "");
  utimesSync(join(yesterday, "codex.exe"), new Date("2026-11-21T00:12:00Z"), new Date("2026-11-21T00:12:00Z"));
  utimesSync(join(today, "codex.exe"), new Date("2026-11-21T00:13:00Z"), new Date("2026-11-21T00:13:00Z"));
  const usual = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = local;
  try {
    assert.deepEqual(
      inTheApp().slice(0, 2),
      [join(today, "codex.exe"), join(yesterday, "codex.exe")],
      "the newest folder the app kept a codex.exe in comes first",
    );
  } finally {
    if (usual === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = usual;
  }
});

test("a codex the app runs from its package comes before the copies it stopped refreshing", () => {
  const local = setup("adapters-codex-package");
  const copied = join(local, "OpenAI", "Codex", "bin", "5b4923dff14fbe66", "codex.exe");
  // The package sits in a folder this account can't list, named for a version that changes with every update. Here it
  // is a folder beside the rest only so the test can make it; nothing but the links below says where it is.
  const resources = join(local, "elsewhere", "OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0", "app", "resources");
  const packaged = join(resources, "codex.exe");
  // What Windows keeps for the package under the account's own folder: one link per command the package declares, each
  // naming a program inside it, and none of them codex.exe.
  const aliases = join(local, "Microsoft", "WindowsApps", "OpenAI.Codex_2p2nqsd0c76g0");
  for (const folder of [dirname(copied), resources, join(resources, "plugins", "chrome"), aliases])
    mkdirSync(folder, { recursive: true });
  for (const program of [copied, packaged]) writeFileSync(program, "");
  symlinkSync(join(resources, "codex-command-runner.exe"), join(aliases, "codex-core-command-runner.exe"));
  symlinkSync(
    join(resources, "plugins", "chrome", "extension-host.exe"),
    join(aliases, "codex-chrome-native-host.exe"),
  );
  // Not every name there is a link, and a link doesn't have to lead into the package: neither is where codex is.
  writeFileSync(join(aliases, "desktop.ini"), "");
  symlinkSync(join(local, "elsewhere", "other.exe"), join(aliases, "other.exe"));
  const stamp = (file: string, time: string) => utimesSync(file, new Date(time), new Date(time));
  stamp(copied, "2026-11-10T00:36:00Z");
  stamp(packaged, "2026-12-11T20:01:00Z");
  const usual = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = local;
  try {
    assert.deepEqual(
      inTheApp().slice(0, 2),
      [packaged, copied],
      "the app's own codex is newer than the last copy it left behind, and is named once",
    );
    // An app that still copies codex out leaves a copy no older than its own, and that copy is the one known to start
    // from outside the package.
    stamp(copied, "2026-12-11T20:01:00Z");
    assert.deepEqual(inTheApp().slice(0, 2), [copied, packaged], "a copy as new as the app's own stays first");
  } finally {
    if (usual === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = usual;
  }
});

test("a program moved while the worker runs is looked up again", () => {
  const folder = setup("adapters-moved");
  const before = join(folder, "5b4923dff14fbe66", "moved-agent");
  mkdirSync(join(folder, "5b4923dff14fbe66"), { recursive: true });
  writeFileSync(before, "", { mode: 0o755 });
  assert.equal(
    findProgram("moved-agent", () => [before]),
    before,
  );
  const after = join(folder, "89cd6612adc9c8d8", "moved-agent");
  mkdirSync(join(folder, "89cd6612adc9c8d8"), { recursive: true });
  writeFileSync(after, "", { mode: 0o755 });
  unlinkSync(before);
  assert.equal(
    findProgram("moved-agent", () => [before, after]),
    after,
    "a cached path that's gone isn't an answer",
  );
});

test("a line of output that's JSON but no message is noise to every plugin", () => {
  const noise = 'null\n42\n"words"\n[]\n';
  for (const adapter of [claude, codex, command, dsh, zcode]) {
    assert.doesNotThrow(() => adapter.read(noise, null, ""));
    assert.doesNotThrow(() => adapter.read(noise, 0, ""));
  }
});
