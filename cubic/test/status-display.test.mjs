import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// 取出某个函数的函数体（到顶格的 end 为止）
const body = (lua, name) => {
  const start = lua.indexOf(`function ${name}(`);
  if (start < 0) return "";
  return lua.slice(start).split(/\nend\n/)[0];
};

test("display status falls back to the active Token Monitor agent when Codex is not busy", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  const fn = body(lua, "display_status");
  assert.match(fn, /status == "working" or status == "needs_user" then return status, nil end/);
  assert.match(fn, /not tm\.stale and tm\.active_tool_id ~= nil/);
  assert.match(fn, /return "working", tm\.active_tool_id/);
  // Codex 的 done / error 超过 30 分钟视为 idle
  assert.match(lua, /STALE_FINISHED_S = 30 \* 60/);
  assert.match(fn, /status == "done" or status == "error"/);
  assert.match(fn, /lastActiveAt/);
  assert.match(fn, /return "idle", nil/);
});

test("every renderer uses display_status instead of the raw Codex status", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.doesNotMatch(lua, /st\.offline and "offline" or st\.codex\.status/);
  assert.ok((lua.match(/= display_status\(\)/g) || []).length >= 4);
});

test("task bar names the active agent and never pairs it with stale Codex activity", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  const ov = body(lua, "CODEX_MONITOR_APP.render_overview");
  assert.match(ov, /local status, active_tool = display_status\(\)/);
  assert.match(ov, /tool_label\(active_tool\) \.\. " active"/);
  assert.match(ov, /active_tool == nil and status == st\.codex\.status/);
  const aq = body(lua, "CODEX_MONITOR_APP.render_aquarium");
  assert.match(aq, /active_tool ~= nil and tool_label\(active_tool\)/);
});
