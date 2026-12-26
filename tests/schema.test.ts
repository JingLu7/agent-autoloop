// Failure modes: published schemas accept an impersonated source, malformed receipts, or credentials in event data;
// the wire contract drifts from the validators, and conformance accepts a server that opens the wrong door.
// Required job structure and inherited object names must not bypass schema checks; Unicode limits count code points.
// FYI notices must accept only an optional boolean without weakening notice limits or changing question receipts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSchema } from "../protocol/schema.ts";
import { parseEvent, parseResult } from "../protocol/validate.ts";

test("notice receipts accept an optional boolean fyi and keep all other boundaries", () => {
  const notice = { title: "已设好", text: "每天九点检查", key: "daily-check" };
  for (const item of [notice, { ...notice, fyi: true }, { ...notice, fyi: false }]) {
    const result = { outcome: "done", notice: [item] };
    assert.deepEqual(parseResult(result), result);
    assert.deepEqual(checkSchema("result", result), []);
  }
  for (const item of [
    ...[null, 0, 1, "true", [], {}].map((fyi) => ({ ...notice, fyi })),
    { ...notice, fyi: true, title: "" },
    { ...notice, fyi: true, title: "x".repeat(201) },
    { ...notice, fyi: true, text: " " },
    { ...notice, fyi: true, text: "x".repeat(4001) },
    { ...notice, fyi: true, key: "x".repeat(101) },
    { ...notice, fyi: true, unknown: true },
  ]) {
    const result = { outcome: "done", notice: [item] };
    assert.throws(() => parseResult(result), /notice/);
    assert.ok(checkSchema("result", result).length);
  }
  const tooMany = { outcome: "done", notice: Array(11).fill({ ...notice, fyi: true }) };
  assert.throws(() => parseResult(tooMany), /notice/);
  assert.ok(checkSchema("result", tooMany).length);
  const ask = { outcome: "done", ask: [{ ...notice, options: ["继续", "暂停"], fyi: true }] };
  assert.throws(() => parseResult(ask), /ask/);
  assert.ok(checkSchema("result", ask).length);
});

test("wire schemas agree with event and receipt boundaries", () => {
  for (const input of [
    { id: "one", type: "app.changed" },
    { id: " ", type: "app.changed", summary: null },
    { id: "one", type: "app.changed", source: "other" },
    { id: 7, type: "invalid" },
    { id: "one", type: "bad type" },
    { id: "one", type: "app.changed", subject: "有中文" },
    { id: "one", type: "app.changed", link: "https://x.test/中文" },
  ]) {
    let accepted = true;
    try {
      parseEvent(input);
    } catch {
      accepted = false;
    }
    assert.equal(checkSchema("event", input).length === 0, accepted);
  }
  const limitedUntil = "2030-01-01T01:00:00Z";
  for (const input of [
    { outcome: "done" },
    { outcome: "nothing" },
    { outcome: "failed" },
    { outcome: "cancelled" },
    { outcome: "done", limitedUntil },
    { outcome: "nothing", limitedUntil },
    { outcome: "failed", limitedUntil },
    { outcome: "cancelled", limitedUntil },
    { outcome: "failed", limitedUntil: "2030-01-01T01:00:00" },
    { outcome: "done", events: [{ id: "x", type: "app.changed" }] },
    { outcome: "unknown" },
    { outcome: "done", ask: [{ title: "选", text: "内容", options: ["一"] }] },
    { outcome: "done", ask: [{ title: "选", text: "内容", options: ["一", "二"], recommend: 2 }] },
    { outcome: "done", later: [{ key: "k", at: "badZ", about: "后来" }] },
    { outcome: "done", bogus: 1 },
    { outcome: "done", summary: "x".repeat(501) },
    { outcome: "done", events: [{ id: "x", type: "app.changed", link: "/tmp/notes.md" }] },
    { outcome: "done", later: [{ key: "k", cancel: true, at: "2026-11-06T16:00:00+08:00" }] },
  ]) {
    let accepted = true;
    try {
      parseResult(input);
    } catch {
      accepted = false;
    }
    assert.equal(checkSchema("result", input).length === 0, accepted, JSON.stringify(input));
  }
});

test("a job can omit the receipt requirement or set it to a boolean", () => {
  const job = {
    run: 1,
    token: "t",
    attempt: 1,
    session: null,
    askFirst: [],
    agent: { id: "a", name: "甲", use: "claude", access: "edit" },
    context: { events: [], answers: [], timers: [], waiting: [], open: [], decided: [] },
  };
  const rule = { name: "意见", cwd: "~/x" };
  assert.deepEqual(checkSchema("job", { ...job, rule }), []);
  for (const doneRequiresReceipt of [true, false, "true", 1, null]) {
    const errors = checkSchema("job", { ...job, rule: { ...rule, doneRequiresReceipt } });
    assert.deepEqual(errors, typeof doneRequiresReceipt === "boolean" ? [] : ["job.rule.doneRequiresReceipt"]);
  }
});

test("schema checks reject inherited names and incomplete tasks or question cards", () => {
  assert.ok(checkSchema("event", { id: "x", type: "one", constructor: "unexpected" }).length);
  assert.ok(checkSchema("job", { run: 1, token: "t", rule: {}, agent: {}, context: {} }).length);
  assert.ok(
    checkSchema("card", { id: 1, version: 1, kind: "ask", state: "open", title: "选", text: "内容", options: [] })
      .length,
  );
  assert.throws(() => checkSchema("constructor", {}));
});

test("published text limits count Unicode characters, including astral code points", () => {
  const event = { id: "x", type: "one", summary: "😀".repeat(200) };
  assert.deepEqual(checkSchema("event", event), []);
  assert.equal(parseEvent(event).summary, event.summary);
  // Without the limit in it, a type one character too long reads as one written with the wrong characters.
  assert.throws(() => parseEvent({ id: "x", type: "a".repeat(65) }), /64/);
  assert.deepEqual(checkSchema("tell-source", { key: "unicode", text: "😀".repeat(20000) }), []);
  const receipt = { outcome: "done", summary: "😀".repeat(500) };
  assert.deepEqual(checkSchema("result", receipt), []);
  assert.equal(parseResult(receipt).summary, receipt.summary);
});

test("usage must be an object of finite nonnegative amounts in JavaScript's safe range", () => {
  for (const usage of [[1], { cost: -1 }, { cost: Infinity }, { input: NaN }, { input: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => parseResult({ outcome: "done", usage }));
    assert.ok(checkSchema("result", { outcome: "done", usage }).length);
  }
  const largest = { input: Number.MAX_SAFE_INTEGER };
  assert.deepEqual(parseResult({ outcome: "done", usage: largest }).usage, largest);
  assert.deepEqual(checkSchema("result", { outcome: "done", usage: largest }), []);
});

test("timer timestamps are real calendar dates in the documented ISO format", () => {
  for (const at of ["2000Z", "2026-02-30T10:00:00Z", "2026-01-01T25:00:00Z"]) {
    const result = { outcome: "done", later: [{ key: "later", at, about: "再查" }] };
    assert.throws(() => parseResult(result));
    assert.ok(checkSchema("result", result).length);
  }
  const result = { outcome: "done", later: [{ key: "later", at: "2028-02-29T10:00:00+08:00", about: "再查" }] };
  assert.doesNotThrow(() => parseResult(result));
  assert.deepEqual(checkSchema("result", result), []);
});
