import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("layout contract defines two pages with rotation", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /PAGE_COUNT\s*=\s*2/);
  assert.match(lua, /TOOL_SLOTS\s*=\s*4/);
  assert.match(lua, /key\.HOME/);
});

test("layout exposes the documented renderer entry points", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /function\s+CODEX_MONITOR_APP\.render_page\b/);
  assert.match(lua, /function\s+CODEX_MONITOR_APP\.render_overview\b/);
  assert.match(lua, /function\s+CODEX_MONITOR_APP\.render_tokens\b/);
  // 已删除的空函数与未引用的图标表不应回来
  assert.doesNotMatch(lua, /render_details|STAGE_ICON|STAGE_TONE|ICON_TONE/);
  assert.match(lua, /function\s+CODEX_MONITOR_APP\.switch_page\b/);
});

test("overview page shows four subscription rings in one row and degrades to dashes", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /TOOL_SLOTS\s*=\s*4/);
  assert.match(lua, /local x = 8 \+ \(i - 1\) \* 76/);
  assert.match(lua, /tm_slots/);
  assert.match(lua, /"--"/);
});

test("usage colors follow four remaining-percent tiers", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /COLOR_INFO\s*=\s*0x60A5FA/);
  assert.match(lua, /remaining\s*>=\s*80\s+then\s+return\s+COLOR_OK/);
  assert.match(lua, /remaining\s*>=\s*50\s+then\s+return\s+COLOR_INFO/);
  assert.match(lua, /remaining\s*>=\s*20\s+then\s+return\s+COLOR_WARN/);
  assert.match(lua, /return\s+COLOR_ERR/);
});

test("tool icons stay at native 20px inside the 40px ring with circular clipping", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /slot\.img = make_img\(p1, rc - 10, ring_y \+ 10, 20, 20\)/);
  assert.match(lua, /slot\.arc_h5 = make_arc\(p1, rc - 20, ring_y, 40, 4,/);
  assert.match(lua, /slot\.arc_d7 = make_arc\(p1, rc - 20, ring_y, 40, 4,/);
  assert.doesNotMatch(lua, /lv_img_set_zoom\(slot\.img/);
  assert.match(lua, /lv_obj_set_style_clip_corner\(slot\.img, true/);
  assert.match(lua, /LV_RADIUS_CIRCLE/);
});

test("pages switch manually via keys only, no auto rotation; HOME exits", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /不自动轮播/);
  assert.equal((lua.match(/restart_rotation/g) || []).length, 0);
  assert.equal((lua.match(/ROTATE_MS/g) || []).length, 0);
  const switchBody = (lua.split(/function\s+CODEX_MONITOR_APP\.switch_page\b/)[1] ?? "").split(/function\s+CODEX_MONITOR_APP\.\w+/)[0];
  assert.match(switchBody, /render_page\(index\)/);
  assert.match(lua, /key\.LEFT/);
  assert.match(lua, /key\.RIGHT/);
  assert.match(lua, /app\.exit/);
});

test("weather panel follows the system settings placeholder", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /weather/);
});

test("overview clock shows ASCII weekday date and local time in the header gap", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /function\s+CODEX_MONITOR_APP\.render_clock\b/);
  assert.match(lua, /card_clock/);
  assert.match(lua, /WEEKDAY_ASCII/);
  assert.match(lua, /"SUN"/);
  assert.match(lua, /clock_time/);
  assert.match(lua, /render_clock\(\)/);
  assert.equal(/[\u4e00-\u9fff]/.test(lua.match(/WEEKDAY_ASCII\s*=\s*\{[\s\S]*?\}/)?.[0] ?? "汉"), false);
});

test("weather uses firmware cubicserver now API and settings location id", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /http\.cubicserver/);
  assert.match(lua, /\/v1\/weather\/now/);
  assert.match(lua, /weather_location_id/);
  assert.match(lua, /lang=en/);
});

test("task bar shows English status and latest activity instead of CJK titles", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /STATUS_LABEL\[status\].*detail/);
  assert.match(lua, /st\.activities/);
  assert.equal(lua.includes("utf8_trunc((pt ~= nil and pt.title)"), false);
});

test("device-facing status labels stay ASCII because firmware fonts have no CJK glyphs", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  const labels = lua.match(/STATUS_LABEL\s*=\s*\{[\s\S]*?\}/)?.[0] ?? "";
  const subs = lua.match(/STATUS_SUB\s*=\s*\{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(labels, /WORKING/);
  assert.equal(/[\u4e00-\u9fff]/.test(labels), false);
  assert.equal(/[\u4e00-\u9fff]/.test(subs), false);
  assert.match(lua, /function\s+ascii_only\b/);
});

test("top clock and weather cards are taller with larger fonts, and every font used is declared", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /ui\.card_clock = make_panel\(p1, 128, 8, 100, 76, 7\)/);
  assert.match(lua, /ui\.card_weather = make_panel\(p1, 234, 8, 78, 76, 7\)/);
  assert.match(lua, /set_font\(ui\.clock_time, FONT_28\)/);
  assert.match(lua, /set_font\(ui\.weather_temp, FONT_20\)/);
  assert.match(lua, /ui\.tm_board = make_panel\(p1, 8, 120, 304, 86, 7\)/);
  // 用到的 FONT_n 都必须声明过，否则读到 nil 全局、字号静默失效
  const declared = new Set([...lua.matchAll(/^local (FONT_\d+) = /gm)].map((m) => m[1]));
  const used = new Set([...lua.matchAll(/\b(FONT_\d+)\b/g)].map((m) => m[1]));
  for (const name of used) assert.ok(declared.has(name), `${name} is used but not declared`);
});

test("state headline shrinks for long words so it never runs under the clock card", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  // 设备实测：24 号 WORKING 127px、NEEDS USER 160px 超出 118px 可用宽度
  assert.match(lua, /working = \{ FONT_20, 37 \}/);
  assert.match(lua, /needs_user = \{ FONT_16, 39 \}/);
  assert.match(lua, /set_width\(ui\.state_big, 118\)/);
  assert.match(lua, /big_style and big_style\[1\] or FONT_24/);
  assert.match(lua, /set_pos\(ui\.state_big, 8, big_style and big_style\[2\] or 34\)/);
});
