import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("working fixture includes both usage durations and safe activity labels", async () => {
  const status = JSON.parse(await readFile("test/fixtures/status-working.json", "utf8"));
  assert.ok(status.usage.windows.some((w) => w.windowDurationMins === 300));
  assert.ok(status.usage.windows.some((w) => w.windowDurationMins === 10080));
  assert.equal(JSON.stringify(status).includes("command"), false);
});

test("offline fixture keeps the stale task but marks codex disconnected", async () => {
  const status = JSON.parse(await readFile("test/fixtures/status-offline.json", "utf8"));
  assert.equal(status.codex_connected, false);
  assert.equal(status.status, "offline");
  assert.ok(status.primary_task, "stale primary task must be preserved");
  assert.equal(status.usage.windows.length, 0);
});

test("missing-window fixture degrades to a single window", async () => {
  const status = JSON.parse(await readFile("test/fixtures/status-missing-window.json", "utf8"));
  assert.equal(status.usage.windows.length, 1);
  assert.equal(status.usage.windows[0].windowDurationMins, 300);
});

test("malformed fixture is not valid JSON and must be rejected by the Lua parser", async () => {
  const raw = await readFile("test/fixtures/status-malformed.json", "utf8");
  assert.throws(() => JSON.parse(raw));
});

test("main.lua owns a safe state model with offline and last_update", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /app\.state\s*=\s*\{/);
  assert.match(lua, /offline/);
  assert.match(lua, /last_update/);
  assert.match(lua, /weather/);
  assert.match(lua, /activities/);
  assert.match(lua, /token_monitor/);
});

test("ring halves come from each tool's own 5H/7D fields, not Codex usage windows", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /fiveHourPercent = valid_number\(item\.fiveHourPercent, 0, 100\)/);
  assert.match(lua, /sevenDayPercent = valid_number\(item\.sevenDayPercent, 0, 100\)/);
  // Codex 自身的 usage.windows、旧单环的 remainingPercent / window、费用与排名都不再解析（2026-12-08 精简）
  assert.doesNotMatch(lua, /find_window|st\.usage|body\.usage/);
  assert.doesNotMatch(lua, /item\.remainingPercent|item\.window|item\.rank|costUsd/);
  // primary_task 只保留 lastActiveAt
  assert.match(lua, /codex\.primary_task = \{ lastActiveAt = valid_number\(pt\.lastActiveAt, 0\) \}/);
});

test("main.lua parses JSON inside pcall and never blocks the UI callback", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /pcall\(sjson\.decode|pcall\(function\(\).*sjson/s);
  assert.match(lua, /http\.get/);
  assert.match(lua, /timeout/);
});

test("main.lua keeps a timestamped last-good snapshot across failures", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /fail_count/);
  assert.match(lua, /last_update\s*=/);
});

test("main.lua keeps one status request in flight and ignores callbacks after stop", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  const poll = lua.match(/local function poll_bridge\(\)[\s\S]*?\r?\nend\r?\n/)?.[0] ?? "";
  assert.ok(poll, "poll_bridge must exist");
  // 在途守卫：有请求未返回时不再发新请求，超过 POLL_STUCK_TICKS 才放行
  assert.match(poll, /if app\.poll_inflight then[\s\S]*?POLL_STUCK_TICKS then return end/);
  // 回调只认最新序号，并在应用退出后直接返回
  const callback = poll.slice(poll.indexOf("function(code, body)"));
  assert.match(callback, /if seq ~= app\.poll_seq then return end/);
  const runningGuard = callback.search(/if not app\.running or CODEX_MONITOR_APP == nil then return end/);
  const handle = callback.indexOf("on_bridge_response(code, body)");
  assert.ok(runningGuard >= 0 && runningGuard < handle, "running guard must precede on_bridge_response");
  assert.match(lua, /app\.running = true\s+app\.poll_inflight = false/);
});
