-- 内置字号探测（加大顶部时钟 / 天气用）：结果写入 probe.log 供电脑端读取
local L = {}
for _, n in ipairs({ 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 42, 44, 46, 48 }) do
  local name = "LV_FONT_MONTSERRAT_" .. n
  L[#L + 1] = name .. "=" .. tostring(rawget(_G, name))
end
for _, n in ipairs({ "LV_FONT_DEFAULT", "LV_FONT_UNSCII_8", "LV_FONT_UNSCII_16", "lv_font_load" }) do
  L[#L + 1] = n .. "=" .. tostring(rawget(_G, n))
end
file.putcontents("/sd/apps/codex_monitor/probe.log", table.concat(L, "\n"))
