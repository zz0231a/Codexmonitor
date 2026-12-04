-- 状态大字宽度探测：各字号下状态词的实际像素宽度，结果写入 probe.log
-- 固件没有 lv_obj_update_layout：先建好标签，等一次刷新后在定时器里读宽度
local L = {}
local function w(s) L[#L + 1] = s end
local function flush() file.putcontents("/sd/apps/codex_monitor/probe.log", table.concat(L, "\n")) end

local labels = {}
local ok, err = pcall(function()
  local root = lv_scr_act()
  lv_obj_clean(root)
  local words = { "WORKING", "NEEDS USER", "OFFLINE", "ERROR", "IDLE", "DONE" }
  local y = 0
  for _, size in ipairs({ 16, 20, 24 }) do
    local font = rawget(_G, "LV_FONT_MONTSERRAT_" .. size)
    for _, word in ipairs(words) do
      local lbl = lv_label_create(root)
      lv_label_set_text(lbl, word)
      lv_obj_set_style_text_font(lbl, font, 0)
      lv_obj_set_pos(lbl, (y >= 216) and 160 or 0, y % 216)
      y = y + 12
      labels[#labels + 1] = { size, word, lbl }
    end
  end
end)
w("create=" .. tostring(ok) .. " " .. tostring(err or ""))
flush()

local t = tmr.create()
t:alarm(800, tmr.ALARM_SINGLE or 0, function()
  local ok2, err2 = pcall(function()
    for _, it in ipairs(labels) do
      w(it[1] .. " " .. it[2] .. " w=" .. tostring(lv_obj_get_width(it[3]))
        .. " h=" .. tostring(lv_obj_get_height and lv_obj_get_height(it[3])))
    end
  end)
  w("measure=" .. tostring(ok2) .. " " .. tostring(err2 or ""))
  flush()
end)
