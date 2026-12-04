import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";

// TM_ICON_IDS 里登记的每个工具都必须有 20x20 的 tm_<id>.png，否则设备上圆环里是空图
test("every registered tool icon exists as a 20x20 PNG", async () => {
  const lua = await readFile("package/main.lua", "utf8");
  const block = lua.match(/TM_ICON_IDS\s*=\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  const ids = [...block.matchAll(/(\w+)\s*=\s*true/g)].map((m) => m[1]);
  assert.ok(ids.includes("antigravity"));
  for (const id of ids) {
    const png = await readFile(`package/assets/tm_${id}.png`);
    assert.equal(png.toString("latin1", 1, 4), "PNG", `${id} is not a PNG`);
    assert.equal(png.readUInt32BE(16), 20, `${id} width`);
    assert.equal(png.readUInt32BE(20), 20, `${id} height`);
    assert.ok((await stat(`package/assets/tm_${id}.png`)).size < 4096);
  }
});
