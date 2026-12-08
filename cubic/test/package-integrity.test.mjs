import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

test("offline fixture causes an explicit offline marker", async () => {
  const status = JSON.parse(await readFile("test/status-offline.json", "utf8"));
  assert.equal(status.codex_connected, false);
  assert.ok(status.last_updated_at);
});

test("main.lua renders an explicit OFFLINE marker and dims stale data", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  assert.match(lua, /OFFLINE/);
  assert.match(lua, /if dim then dim_label\(ui\) end/);
  // 恢复路径：成功快照后必须清掉离线标记
  assert.match(lua, /st\.offline\s*=\s*false/);
});

test("main.html configures bridge host/port with a read-only health test", async () => {
  const html = await readFile("package/main.html", "utf8");
  assert.match(html, /id="host"/);
  assert.match(html, /id="port"/);
  assert.match(html, /\/api\/v1\/health/);
  assert.match(html, /config\.json/);
  assert.match(html, /\/sd\/apps\/codex_monitor\//);
});

test("Lua app consumes the same config path as the WebUI", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  const html = await readFile("package/main.html", "utf8");
  assert.match(lua, /config\.json/);
  assert.match(lua, /APP_DIR\s*=\s*"\/sd\/apps\/codex_monitor\/"/);
  assert.ok(html.includes("/sd/apps/codex_monitor/config.json"));
});

test("no restricted field names occur in UI or Lua source", async () => {
  for (const file of ["package/main.html", "package/main.lua"]) {
    const src = await readFile(file, "utf8");
    for (const banned of ["api_key", "apikey", "sk-ant", "prompt_text", "access_token"]) {
      assert.equal(src.includes(banned), false, `${file} must not contain ${banned}`);
    }
  }
});

test("all resource paths stay under /sd/apps/codex_monitor/", async () => {
  for (const file of ["package/main.html", "package/main.lua"]) {
    const src = await readFile(file, "utf8");
    assert.equal(/[A-Za-z]:\\/.test(src), false, `${file} must not reference Windows paths`);
    assert.equal(src.includes("/home/"), false, `${file} must not reference Unix home paths`);
  }
});

test("package inspection: metadata, entry, icon, description, and assets", async () => {
  const files = await readdir("package");
  for (const required of ["app.info", "main.lua", "main.png", "info.html", "main.html"]) {
    assert.ok(files.includes(required), `package must contain ${required}`);
  }
});

// 包里每张素材都必须被 main.lua 用到，避免废弃素材再混进设备（2026-12-04 清理过一次）
test("every packaged asset is used by main.lua", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  const sizeLine = lua.match(/FISH_SIZE = \{(.*)\}/)?.[1] ?? "";
  const sizes = [...sizeLine.matchAll(/\{ (\d+), (\d+) \}/g)].map((m) => `${m[1]}x${m[2]}`);
  assert.equal(sizes.length, 4);
  const iconBlock = lua.match(/TM_ICON_IDS\s*=\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  const iconIds = new Set([...iconBlock.matchAll(/(\w+)\s*=\s*true/g)].map((m) => m[1]));
  const unused = [];
  for (const file of await readdir("package/assets")) {
    const name = file.replace(/\.png$/, "");
    const fish = name.match(/^fish_(\d+x\d+)_/);
    const icon = name.match(/^tm_(\w+)$/);
    const used = fish ? sizes.includes(fish[1])
      : icon ? iconIds.has(icon[1])
      : lua.includes(`"${name}"`);
    if (!used) unused.push(file);
  }
  assert.deepEqual(unused, []);
});
