import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/main.js";
import { createStatusServer } from "../src/server.js";
import { createStateStore } from "../src/state-store.js";

test("config with a UTF-8 BOM (Notepad) is still parsed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bridge-config-"));
  const file = path.join(dir, "config.json");
  await writeFile(file, "\uFEFF" + JSON.stringify({ host: "0.0.0.0", allow: ["10.0.0.2"] }), "utf8");
  const config = await loadConfig(file);
  assert.equal(config.host, "0.0.0.0");
  assert.deepEqual(config.allow, ["10.0.0.2"]);
  assert.equal(config.hookPort, 8974);
});

test("malformed config fails loudly instead of silently binding to loopback", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bridge-config-"));
  const file = path.join(dir, "config.json");
  await writeFile(file, '{ "host": "0.0.0.0", }', "utf8");
  await assert.rejects(() => loadConfig(file), /invalid JSON in config/);
  await writeFile(file, "[1,2]", "utf8");
  await assert.rejects(() => loadConfig(file), /must be a JSON object/);
});

test("missing config falls back to defaults", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bridge-config-"));
  const config = await loadConfig(path.join(dir, "absent.json"));
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 8973);
});

test("status server reports a port already in use as a startup error", async () => {
  const first = await createStatusServer(createStateStore(), { host: "127.0.0.1", port: 0 });
  const port = Number(new URL(first.url).port);
  try {
    await assert.rejects(() => createStatusServer(createStateStore(), { host: "127.0.0.1", port }), /EADDRINUSE/);
  } finally {
    await first.close();
  }
});
