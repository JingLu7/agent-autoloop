// Failure modes: clearing one review slot drops the other slot's saved session, or pruning removes a fresh PR's review
// session while a session older than seven days is kept.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  clearReviewSlot,
  pruneStaleSessions,
  readReviewSession,
  reviewSlotDir,
  saveReviewSession,
} from "../plugins/delivery/review-sessions.ts";

const DAY = 24 * 60 * 60_000;
const sessionId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function tempDir() {
  return mkdtempSync(join(tmpdir(), "agent-autoloop-review-sessions-"));
}

test("clearing one review slot keeps the other slot and its metadata", () => {
  const dir = tempDir();
  try {
    const first = { sessionId: sessionId(1), model: "gpt-test", effort: "high", snapshotDir: "" };
    const second = { sessionId: sessionId(2), model: "gpt-test", effort: "high", snapshotDir: "" };
    first.snapshotDir = reviewSlotDir("example/app", 8, "first", dir);
    second.snapshotDir = reviewSlotDir("example/app", 8, "second", dir);
    mkdirSync(first.snapshotDir, { recursive: true });
    mkdirSync(second.snapshotDir, { recursive: true });
    saveReviewSession("example/app", 8, "first", first, dir);
    saveReviewSession("example/app", 8, "second", second, dir);

    clearReviewSlot("example/app", 8, "first", dir);

    assert.equal(readReviewSession("example/app", 8, "first", dir), null);
    assert.deepEqual(readReviewSession("example/app", 8, "second", dir), second);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneStaleSessions removes only PR sessions older than seven days", () => {
  const dir = tempDir();
  try {
    const old = { sessionId: sessionId(3), model: "gpt-test", effort: "high", snapshotDir: "" };
    const fresh = { sessionId: sessionId(4), model: "gpt-test", effort: "high", snapshotDir: "" };
    old.snapshotDir = reviewSlotDir("example/app", 8, "review", dir);
    fresh.snapshotDir = reviewSlotDir("example/app", 9, "review", dir);
    mkdirSync(old.snapshotDir, { recursive: true });
    mkdirSync(fresh.snapshotDir, { recursive: true });
    saveReviewSession("example/app", 8, "review", old, dir);
    saveReviewSession("example/app", 9, "review", fresh, dir);

    const oldRoot = join(dir, "example--app--pr-8");
    const oldMeta = JSON.parse(readFileSync(join(oldRoot, "meta.json"), "utf8"));
    oldMeta.updatedAt = Date.now() - 8 * DAY;
    writeFileSync(join(oldRoot, "meta.json"), JSON.stringify(oldMeta));
    pruneStaleSessions(dir, Date.now());

    assert.equal(existsSync(oldRoot), false);
    assert.equal(readReviewSession("example/app", 8, "review", dir), null);
    assert.deepEqual(readReviewSession("example/app", 9, "review", dir), fresh);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
