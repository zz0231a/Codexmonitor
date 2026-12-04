import { test } from "node:test";
import assert from "node:assert/strict";
import { createStateStore } from "../src/state-store.js";
import { createSourceArbiter } from "../src/source-arbiter.js";
import { normalizeBridgeEvent, type BridgeEvent } from "../src/event-model.js";

function hookEvent(status: BridgeEvent["status"], at: number, extra: Record<string, unknown> = {}): BridgeEvent {
  return normalizeBridgeEvent({ status, event: extra.event ?? "UserPromptSubmit", at, session_id: extra.session_id ?? "s1", ...extra }, "hook", at, "test-salt");
}

function jsonlEvent(status: BridgeEvent["status"], at: number, extra: Record<string, unknown> = {}): BridgeEvent {
  return normalizeBridgeEvent({ status, event: extra.event ?? "event_msg:task_complete", at, session_id: extra.session_id ?? "s1", ...extra }, "jsonl", at, "test-salt");
}

test("hook wins for ten seconds, then jsonl may advance state", () => {
  let now = 100_000;
  const store = createStateStore();
  const arbiter = createSourceArbiter(store, { hookPriorityMs: 10_000, now: () => now });
  arbiter.accept(hookEvent("working", now));
  now += 5_000;
  assert.equal(arbiter.accept(jsonlEvent("done", now)), false);
  now += 6_000;
  assert.equal(arbiter.accept(jsonlEvent("done", now)), true);
  assert.equal(store.current()?.status, "done");
});

test("hook priority is per session and does not block other sessions", () => {
  let now = 100_000;
  const store = createStateStore();
  const arbiter = createSourceArbiter(store, { hookPriorityMs: 10_000, now: () => now });
  arbiter.accept(hookEvent("working", now, { session_id: "session-a" }));
  now += 1_000;
  assert.equal(arbiter.accept(jsonlEvent("done", now, { session_id: "session-b" })), true);
  assert.equal(store.current()?.status, "working");
});

test("older working event cannot regress a newer terminal event", () => {
  const store = createStateStore();
  const arbiter = createSourceArbiter(store, { hookPriorityMs: 10_000, now: () => 1_000 });
  arbiter.accept(jsonlEvent("done", 200));
  assert.equal(arbiter.accept(jsonlEvent("working", 199)), false);
  assert.equal(store.current()?.status, "done");
});

test("projects sanitized project name and caps activities at five", () => {
  const store = createStateStore();
  const arbiter = createSourceArbiter(store, { now: () => 50 });
  for (let i = 1; i <= 6; i += 1) {
    arbiter.accept(hookEvent("working", i, { event: "PreToolUse", project: "secret-project" }));
  }
  const snapshot = store.current();
  assert.equal(snapshot?.primaryTask?.title, "secret-project");
  assert.equal(snapshot?.activities.length, 5);
  assert.equal(JSON.stringify(snapshot).includes("C:\\"), false);
});

test("a working session with no new events is downgraded to idle after the stale limit", () => {
  let now = 1_000_000;
  const store = createStateStore();
  const arbiter = createSourceArbiter(store, { now: () => now, staleWorkingMs: 30 * 60_000 });
  arbiter.accept(hookEvent("working", now, { event: "PreToolUse" }));
  now += 29 * 60_000;
  arbiter.refresh();
  assert.equal(store.current()?.status, "working");
  now += 2 * 60_000;
  arbiter.refresh();
  assert.equal(store.current()?.status, "idle");
  assert.equal(store.current()?.activities.at(-1)?.summary, "no recent activity");
  // 之后的新事件仍能把会话恢复为 working
  now += 1_000;
  assert.equal(arbiter.accept(hookEvent("working", now, { event: "PreToolUse" })), true);
  assert.equal(store.current()?.status, "working");
});

test("needs_user waits longer than working before being downgraded", () => {
  let now = 1_000_000;
  const store = createStateStore();
  const arbiter = createSourceArbiter(store, { now: () => now });
  arbiter.accept(hookEvent("needs_user", now, { event: "PermissionRequest" }));
  now += 60 * 60_000;
  arbiter.refresh();
  assert.equal(store.current()?.status, "needs_user");
  now += 61 * 60_000;
  arbiter.refresh();
  assert.equal(store.current()?.status, "idle");
});

test("replayed old working records are accepted as idle without flooding activities", () => {
  const now = Date.parse("2026-12-04T10:00:00Z");
  const store = createStateStore();
  const arbiter = createSourceArbiter(store, { now: () => now });
  const old = now - 2 * 24 * 3600_000;
  for (let i = 0; i < 3; i += 1) {
    arbiter.accept(jsonlEvent("working", old + i * 1000, { event: "response_item:function_call" }));
  }
  assert.equal(store.current()?.status, "idle");
  assert.equal(store.current()?.activities.some((a) => a.summary === "no recent activity"), false);
});

test("refresh without expiry does not touch lastUpdatedAt", () => {
  let now = 1_000_000;
  let storeClock = 1;
  const store = createStateStore(() => storeClock);
  const arbiter = createSourceArbiter(store, { now: () => now });
  arbiter.accept(hookEvent("done", now, { event: "Stop" }));
  storeClock = 99;
  now += 1000;
  arbiter.refresh();
  assert.equal(store.lastUpdatedAt(), 1);
});
