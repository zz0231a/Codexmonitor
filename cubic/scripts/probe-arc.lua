-- 圆弧接口探测（上下半圆仪表用）：结果写入 probe.log 供电脑端读取
local L = {}
local function w(s) L[#L + 1] = s end
local function has(name) w(name .. "=" .. tostring(type(rawget(_G, name)))) end
local function const(name) w(name .. "=" .. tostring(rawget(_G, name))) end

for _, n in ipairs({
  "lv_arc_create", "lv_arc_set_bg_angles", "lv_arc_set_angles", "lv_arc_set_start_angle",
  "lv_arc_set_end_angle", "lv_arc_set_mode", "lv_arc_set_rotation", "lv_arc_set_value",
  "lv_arc_set_range", "lv_arc_get_angle_start", "lv_arc_get_angle_end", "lv_arc_get_value",
  "lv_obj_set_style_arc_rounded",
}) do has(n) end
for _, n in ipairs({
  "LV_ARC_MODE_NORMAL", "LV_ARC_MODE_REVERSE", "LV_ARC_MODE_SYMMETRICAL",
  "LV_TEXT_ALIGN_LEFT", "LV_TEXT_ALIGN_RIGHT", "LV_TEXT_ALIGN_CENTER",
  "LV_FONT_MONTSERRAT_8", "LV_PART_INDICATOR", "LV_PART_KNOB",
}) do const(n) end

-- 功能验证：下半圆 bg 4..176，反向模式，值 30，读回指示弧角度
local ok, err = pcall(function()
  local root = lv_scr_act()
  lv_obj_clean(root)
  local a = lv_arc_create(root)
  lv_obj_set_pos(a, 10, 10)
  lv_obj_set_size(a, 30, 30)
  lv_arc_set_range(a, 0, 100)
  lv_arc_set_bg_angles(a, 4, 176)
  local rev = rawget(_G, "LV_ARC_MODE_REVERSE")
  if rev ~= nil and lv_arc_set_mode then lv_arc_set_mode(a, rev) end
  lv_arc_set_value(a, 30)
  if lv_arc_get_angle_start then w("reverse30.start=" .. tostring(lv_arc_get_angle_start(a))) end
  if lv_arc_get_angle_end then w("reverse30.end=" .. tostring(lv_arc_get_angle_end(a))) end
  local b = lv_arc_create(root)
  lv_arc_set_range(b, 0, 100)
  lv_arc_set_bg_angles(b, 184, 356)
  lv_arc_set_value(b, 30)
  if lv_arc_get_angle_start then w("top30.start=" .. tostring(lv_arc_get_angle_start(b))) end
  if lv_arc_get_angle_end then w("top30.end=" .. tostring(lv_arc_get_angle_end(b))) end
  lv_obj_del(a)
  lv_obj_del(b)
end)
w("functional=" .. tostring(ok) .. " " .. tostring(err or ""))

file.putcontents("/sd/apps/codex_monitor/probe.log", table.concat(L, "\n"))
