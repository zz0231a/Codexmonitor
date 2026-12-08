import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("token page shows four dynamic slots with 5H/7D half rings", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /PAGE_COUNT\s*=\s*2/);
  assert.match(lua, /TOOL_SLOTS\s*=\s*4/);
  assert.match(lua, /function\s+CODEX_MONITOR_APP\.render_tokens\b/);
  assert.match(lua, /token_monitor/);
  assert.match(lua, /render_half_ring\(slot\.arc_h5, slot\.pct_h5, tool\.fiveHourPercent, dim\)/);
  assert.match(lua, /render_half_ring\(slot\.arc_d7, slot\.pct_d7, tool\.sevenDayPercent, dim\)/);
  assert.match(lua, /tm_slots/);
});

test("poll refresh does not restyle hidden pages or reload unchanged logos", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /last_img\[ref\]\s*==\s*src/);
  assert.match(lua, /switched\s*=\s*app\.page_index\s*~=\s*index/);
  assert.match(lua, /set_visible\(app\.pages\[i\]/);
  assert.equal((lua.match(/apply_dim\(false\)/g) || []).length, 0);
});

test("token totals accept string counts and recover 32-bit overflow", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /function\s+coerce_number\b/);
  assert.match(lua, /function\s+parse_count\b/);
  assert.match(lua, /4294967296\.0/);
  assert.match(lua, /tonumber\(value\)/);
});

test("token page formats compact totals and keeps ASCII tool labels", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /function\s+compact_num\b/);
  assert.match(lua, /TOOL_LABEL/);
  assert.match(lua, /CODEX/);
  assert.match(lua, /WBUDDY/);
  assert.match(lua, /deepseek\s*=\s*"DSEEK"/);
  assert.match(lua, /dsh\s*=\s*"DSEEK"/);
  assert.match(lua, /TM_ICON_IDS\s*=\s*\{[\s\S]*?dsh\s*=\s*true/);
  assert.match(lua, /TM_ICON_IDS\s*=\s*\{[\s\S]*?antigravity\s*=\s*true/);
  assert.equal(/[\u4e00-\u9fff]/.test(lua.match(/TOOL_LABEL\s*=\s*\{[\s\S]*?\}/)?.[0] ?? "汉"), false);
});

test("top label shows the highest-usage tool name and falls back to CODEX", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /function\s+tm_top_tool_label\b/);
  assert.match(lua, /set_text\(ui\.codex_label, top_tool\)/);
  assert.match(lua, /todayTokens/);
  assert.match(lua, /return "CODEX"/);
});

test("each tool ring is split into a 5H top half and a 7D bottom half", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  // 上半 190→350 正向、下半 10→170 反向，两条弧都从 9 点钟方向起
  assert.match(lua, /RING_H5_START, RING_H5_END = 190, 350/);
  assert.match(lua, /RING_D7_START, RING_D7_END = 10, 170/);
  assert.match(lua, /ARC_MODE_REVERSE = rawget\(_G, "LV_ARC_MODE_REVERSE"\)/);
  assert.match(lua, /slot\.arc_h5 = make_arc\([^)]*RING_H5_START, RING_H5_END\)/);
  assert.match(lua, /slot\.arc_d7 = make_arc\([^)]*RING_D7_START, RING_D7_END, ARC_MODE_REVERSE\)/);
  assert.match(lua, /lv_arc_set_mode\(ref, mode\)/);
  // 数据来源：上半 fiveHourPercent、下半 sevenDayPercent
  assert.match(lua, /render_half_ring\(slot\.arc_h5, slot\.pct_h5, tool\.fiveHourPercent, dim\)/);
  assert.match(lua, /render_half_ring\(slot\.arc_d7, slot\.pct_d7, tool\.sevenDayPercent, dim\)/);
  // 旧的整圆单值不再用于第 1 页
  assert.doesNotMatch(lua, /slot\.arc\b(?!_)/);
  assert.doesNotMatch(lua, /slot\.pct\b(?!_)/);
});

test("ring percentages read as 5H/7D with a percent sign and dashes when missing", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  // 以环心 rc 为界：“/”居中在环心下方，左段右对齐、右段左对齐
  assert.match(lua, /slot\.pct_h5 = make_pct_part\(rc - 38, 35, TEXT_ALIGN_RIGHT, "--"\)/);
  assert.match(lua, /slot\.pct_slash = make_pct_part\(rc - 3, 6, TEXT_ALIGN_CENTER, "\/"\)/);
  assert.match(lua, /slot\.pct_d7 = make_pct_part\(rc \+ 3, 35, TEXT_ALIGN_LEFT, "--"\)/);
  assert.match(lua, /slot\.name = make_label\(p1, rc - 38, ring_y \+ 60, "--"\)/);
  assert.match(lua, /pct == nil and "--" or \(tostring\(math\.floor\(pct \+ 0\.5\)\) \.\. "%"\)/);
  assert.match(lua, /local TEXT_ALIGN_LEFT = rawget\(_G, "LV_TEXT_ALIGN_LEFT"\)/);
});

test("each ring shows 5H and 7D reset countdowns beside its upper and lower half", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /fiveHourResetsAt = valid_number\(item\.fiveHourResetsAt, 1\)/);
  assert.match(lua, /sevenDayResetsAt = valid_number\(item\.sevenDayResetsAt, 1\)/);
  // 环右侧、上下半圆高度，10 号字，宽 24 正好到格右缘（环心左移 5px 腾出位置）
  assert.match(lua, /local rc = cx - 5/);
  assert.match(lua, /make_label\(p1, rc \+ 19, y, ""\)/);
  const resetFn = (lua.split(/local function make_reset_label\b/)[1] ?? "").split(/\n    end\n/)[0];
  assert.match(resetFn, /set_font\(ref, FONT_10\)/);
  assert.match(resetFn, /set_width\(ref, 24\)/);
  assert.match(lua, /slot\.reset_h5 = make_reset_label\(ring_y \+ 2\)/);
  assert.match(lua, /slot\.reset_d7 = make_reset_label\(ring_y \+ 27\)/);
  // 以桥接时间计算，单位只取一个（设备实测 10 号字最宽 "45m" 24px）
  assert.match(lua, /fmt_countdown\(tool\.fiveHourResetsAt, st\.last_update\)/);
  assert.match(lua, /fmt_countdown\(tool\.sevenDayResetsAt, st\.last_update\)/);
  const fn = (lua.split(/local function fmt_countdown\b/)[1] ?? "").split(/\nend\n/)[0];
  assert.match(fn, /left >= 86400 then return .*"d"/);
  assert.match(fn, /left >= 3600 then return .*"h"/);
  assert.match(fn, /"m"/);
  assert.match(fn, /if left <= 0 then return "" end/);
});
