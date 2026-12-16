import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTokenMonitorReader, projectTokenMonitor, rebuildHubRecords } from "../src/token-monitor.js";

const NOW = Date.parse("2026-09-21T03:00:00.000Z");
const FIXTURE_URL = new URL("./fixtures/token-monitor-hub.json", import.meta.url);

async function loadHub(): Promise<unknown> {
  return JSON.parse(await readFile(FIXTURE_URL, "utf8"));
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test("ranks the top eight clients by all-time tokens and uses the next reset window", async () => {
  const hub = await loadHub();
  const { snapshot } = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW);
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.stale, false);
  assert.deepEqual(snapshot.tools.map((tool) => tool.id), ["codex", "cursor", "workbuddy", "kimi", "grok", "claude"]);
  assert.deepEqual(snapshot.tools.map((tool) => tool.rank), [1, 2, 3, 4, 5, 6]);
  assert.equal(snapshot.tools[0]?.fiveHourPercent, 82);
  assert.equal(snapshot.tools[0]?.sevenDayPercent, 78);
  // 圆环旁倒计时：各窗口自己的重置时间，epoch 秒整数
  assert.equal(snapshot.tools[0]?.fiveHourResetsAt, Date.parse("2026-09-21T06:21:29.000Z") / 1000);
  assert.equal(snapshot.tools[0]?.sevenDayResetsAt, Date.parse("2026-09-27T07:48:07.000Z") / 1000);
  assert.equal(snapshot.tools[1]?.fiveHourPercent, null);
  assert.equal(snapshot.tools[1]?.sevenDayPercent, 85);
  // 只有 7 天窗口的工具：5 小时重置时间为 null，不借用别的窗口
  assert.equal(snapshot.tools[1]?.fiveHourResetsAt, null);
  assert.equal(snapshot.tools[1]?.sevenDayResetsAt, Date.parse("2026-09-23T02:53:09.000Z") / 1000);
  assert.equal(snapshot.tools[2]?.fiveHourPercent, null);
  assert.equal(snapshot.tools[2]?.sevenDayPercent, null);
  assert.equal(snapshot.tools[2]?.fiveHourResetsAt, null);
  assert.equal(snapshot.tools[2]?.sevenDayResetsAt, null);
  assert.equal(snapshot.tools[3]?.fiveHourPercent, null);
  // 旧单环的 remainingPercent / window 已移除（2026-12-08），不应再出现
  assert.equal("remainingPercent" in (snapshot.tools[0] ?? {}), false);
  assert.equal("window" in (snapshot.tools[0] ?? {}), false);
  // 今日 per-client tokens：fixture today clients = codex/cursor/grok，其余为 null
  assert.equal(snapshot.tools[0]?.todayTokens, 598305);
  assert.equal(snapshot.tools[1]?.todayTokens, 1207535);
  assert.equal(snapshot.tools[2]?.todayTokens, null);
  assert.equal(snapshot.tools[4]?.todayTokens, 11083421);
});

test("5H/7D come from their own windows and a monthly billing window never leaks into the rings", async () => {
  const hub = clone(await loadHub()) as {
    devices: { aipc: { limits: { providers: Array<Record<string, unknown>> } } };
  };
  hub.devices.aipc.limits.providers.push({
    provider: "kimi",
    status: "ok",
    updatedAt: "2026-09-21T03:00:00.000Z",
    windows: [
      { kind: "session", remainingPercent: 100, resetsAt: "2026-09-21T06:00:00.000Z", showMeter: true, windowMinutes: 300 },
      { kind: "weekly", remainingPercent: 100, resetsAt: "2026-09-28T02:00:00.000Z", showMeter: true, windowMinutes: 10080 },
      { kind: "billing", remainingPercent: 73, resetsAt: "2026-10-20T00:00:00.000Z", showMeter: true },
    ],
  });
  const { snapshot } = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW);
  const kimi = snapshot.tools.find((tool) => tool.id === "kimi");
  assert.equal(kimi?.fiveHourPercent, 100);
  assert.equal(kimi?.sevenDayPercent, 100);
  assert.equal(kimi?.fiveHourResetsAt, Date.parse("2026-09-21T06:00:00.000Z") / 1000);
  assert.equal(kimi?.sevenDayResetsAt, Date.parse("2026-09-28T02:00:00.000Z") / 1000);
});

test("replaces a lower slot when another client overtakes it", async () => {
  const hub = clone(await loadHub()) as { devices: { aipc: { periods: { allTime: { clients: Record<string, number> } } } } };
  hub.devices.aipc.periods.allTime.clients.claude = 200000000;
  hub.devices.aipc.periods.allTime.clients.kimi = 1000;
  const { snapshot } = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW);
  assert.deepEqual(snapshot.tools.map((tool) => tool.id), ["codex", "cursor", "workbuddy", "claude", "grok", "kimi"]);
  assert.equal(snapshot.tools[3]?.id, "claude");
  assert.equal(snapshot.tools[3]?.fiveHourPercent, null);
});

test("does not leak account identity into the projection", async () => {
  const hub = await loadHub();
  const { snapshot } = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("hidden@example.com"), false);
  assert.equal(serialized.includes("secret-account-key"), false);
  assert.equal(serialized.toLowerCase().includes("email"), false);
});

test("sums the last seven calendar days and ignores older history rows", async () => {
  const hub = await loadHub();
  const { snapshot } = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW);
  assert.equal(snapshot.last7?.tokens, 170874580);
  assert.ok((snapshot.last7?.costUsd ?? 0) < 200);
  assert.equal(snapshot.today?.tokens, 12889261);
  assert.equal(snapshot.allTime?.tokens, 2235547008);
});

test("aggregates allTime today and clients across hub devices", async () => {
  const hub = clone(await loadHub()) as {
    devices: Record<string, {
      periods: {
        today: { totalTokens: number; costUsd: number; clients: Record<string, number> };
        allTime: { totalTokens: number; costUsd: number; clients: Record<string, number> };
      };
    }>;
  };
  hub.devices.home = {
    periods: {
      today: { totalTokens: 1000, costUsd: 1, clients: { kimi: 1000 } },
      allTime: { totalTokens: 400000000, costUsd: 40, clients: { kimi: 400000000 } },
    },
  };
  const { snapshot } = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW);
  assert.equal(snapshot.allTime?.tokens, 2235547008 + 400000000);
  assert.equal(snapshot.today?.tokens, 12889261 + 1000);
  assert.equal(snapshot.tools.find((tool) => tool.id === "kimi")?.todayTokens, 1000);
  assert.equal(snapshot.tools[0]?.fiveHourPercent, 82);
});

test("marks a snapshot stale after twelve minutes", async () => {
  const hub = await loadHub();
  const { snapshot } = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW + 13 * 60 * 1000);
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.stale, true);
});

test("computes burn rate then idles after twenty seconds without growth", async () => {
  const hub = clone(await loadHub()) as { devices: { aipc: { periods: { today: { totalTokens: number } } } } };
  const first = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW);
  hub.devices.aipc.periods.today.totalTokens += 2400;
  const second = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW + 60_000, first.rateState);
  assert.equal(second.snapshot.rate.idle, false);
  assert.equal(second.snapshot.rate.tokensPerMin, 2400);
  const third = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW + 60_000 + 21_000, second.rateState);
  assert.equal(third.snapshot.rate.idle, true);
  assert.equal(third.snapshot.rate.tokensPerMin, null);
});

test("tracks the tool whose daily tokens grow and clears it after three idle minutes", async () => {
  const hub = clone(await loadHub()) as {
    devices: { aipc: { periods: { today: { totalTokens: number; clients: Record<string, number> } } } };
  };
  const first = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW);
  assert.equal(first.snapshot.activeToolId, null);

  hub.devices.aipc.periods.today.totalTokens += 900;
  hub.devices.aipc.periods.today.clients.cursor += 900;
  const second = projectTokenMonitor(
    hub,
    { deviceId: "aipc" },
    NOW + 10_000,
    first.rateState,
    first.activityState,
  );
  assert.equal(second.snapshot.activeToolId, "cursor");

  const stillActive = projectTokenMonitor(
    hub,
    { deviceId: "aipc" },
    NOW + 189_999,
    second.rateState,
    second.activityState,
  );
  assert.equal(stillActive.snapshot.activeToolId, "cursor");

  const expired = projectTokenMonitor(
    hub,
    { deviceId: "aipc" },
    NOW + 190_000,
    stillActive.rateState,
    stillActive.activityState,
  );
  assert.equal(expired.snapshot.activeToolId, null);
});

test("reader returns an empty snapshot when the hub file is missing", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "tm-empty-"));
  const reader = createTokenMonitorReader({ dir, now: () => NOW });
  const snapshot = reader.poll();
  assert.equal(snapshot.available, false);
  assert.equal(snapshot.tools.length, 0);
});

test("reader loads hub-devices.json from the given directory", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "tm-dir-"));
  await writeFile(path.join(dir, "hub-devices.json"), await readFile(FIXTURE_URL));
  await writeFile(path.join(dir, "settings.json"), JSON.stringify({ deviceId: "aipc" }));
  const reader = createTokenMonitorReader({ dir, now: () => NOW });
  const snapshot = reader.poll();
  assert.equal(snapshot.tools[0]?.id, "codex");
  assert.equal(snapshot.tools[0]?.fiveHourPercent, 82);
});

test("include list keeps only subscription tools but totals stay machine-wide", async () => {
  const hub = await loadHub();
  const all = projectTokenMonitor(hub, null, NOW).snapshot;
  const only = projectTokenMonitor(hub, null, NOW, null, null, ["claude", "codex", "kimi", "antigravity"]).snapshot;
  assert.deepEqual(only.tools.map((t) => t.id), ["codex", "kimi", "claude"]);
  assert.deepEqual(only.tools.map((t) => t.rank), [1, 2, 3]);
  assert.equal(only.tools.some((t) => ["cursor", "workbuddy", "grok", "dsh"].includes(t.id)), false);
  // 底部合计与全机一致，不受白名单影响
  assert.deepEqual(only.today, all.today);
  assert.deepEqual(only.allTime, all.allTime);
  assert.deepEqual(only.last7, all.last7);
});

test("active tool is chosen only among included tools", async () => {
  const hub = await loadHub() as { devices: Record<string, { periods: { today: { clients: Record<string, number> } } }> };
  const include = ["claude", "codex", "kimi", "antigravity"];
  const first = projectTokenMonitor(hub, null, NOW, null, null, include);
  const next = clone(hub);
  const clients = next.devices.aipc.periods.today.clients;
  clients.grok += 500_000; // 不在白名单里的工具增长最多
  clients.codex += 1_000;
  const second = projectTokenMonitor(next, null, NOW + 5_000, first.rateState, first.activityState, include);
  assert.equal(second.snapshot.activeToolId, "codex");
});

test("empty include list means all tools", async () => {
  const hub = await loadHub();
  const all = projectTokenMonitor(hub, null, NOW).snapshot;
  const empty = projectTokenMonitor(hub, null, NOW, null, null, []).snapshot;
  assert.deepEqual(empty.tools.map((t) => t.id), all.tools.map((t) => t.id));
});

test("each tool gets its own five-minute average rate for fish speed", async () => {
  const hub = clone(await loadHub()) as {
    devices: { aipc: { periods: { today: { totalTokens: number; clients: Record<string, number> } } } };
  };
  const clients = hub.devices.aipc.periods.today.clients;
  const first = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW);
  const cursorOf = (r: typeof first) => r.snapshot.tools.find((t) => t.id === "cursor")?.tokensPerMin;
  const codexOf = (r: typeof first) => r.snapshot.tools.find((t) => t.id === "codex")?.tokensPerMin;
  assert.equal(cursorOf(first), 0);

  // cursor 一次批量刷新 +50_000，codex 不动：各算各的，分母固定 5 分钟
  clients.cursor += 50_000;
  const second = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW + 60_000, first.rateState, first.activityState);
  assert.equal(cursorOf(second), 10_000);
  assert.equal(codexOf(second), 0);

  // 再过 4 分 59 秒仍在窗口内
  const third = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW + 359_000, second.rateState, second.activityState);
  assert.equal(cursorOf(third), 10_000);

  // 增长那一拍滑出 5 分钟窗口后回到 0
  const fourth = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW + 361_000, third.rateState, third.activityState);
  assert.equal(cursorOf(fourth), 0);

  // 当日没有用量、不在 today.clients 里的上榜工具速率为 0，而不是 null
  const unused = fourth.snapshot.tools.find((t) => t.todayTokens === null);
  if (unused) assert.equal(unused.tokensPerMin, 0);
  assert.equal(projectTokenMonitor(hub, { deviceId: "aipc" }, NOW).snapshot.tools.every((t) => t.tokensPerMin === 0), true);

  // 跨日清零（当日值变小）不算负增长
  clients.cursor = 10;
  const fifth = projectTokenMonitor(hub, { deviceId: "aipc" }, NOW + 365_000, fourth.rateState, fourth.activityState);
  assert.equal(cursorOf(fifth), 0);
});

/** 仿照 Token Monitor 0.109：外壳行留空子对象，periods.* 与 history.daily[i] 各占一行。 */
function splitLikeTokenMonitor(hub: any): { name: string; part: string; value: string }[] {
  const rows = [{ name: "[]", part: "[]", value: JSON.stringify({ ...hub, devices: {} }) }];
  for (const [id, device] of Object.entries<any>(hub.devices)) {
    const name = JSON.stringify(["devices", id]);
    const shell = { ...device, periods: {}, history: { ...device.history, daily: [] } };
    rows.push({ name, part: "[]", value: JSON.stringify(shell) });
    for (const [key, period] of Object.entries(device.periods ?? {})) {
      rows.push({ name, part: JSON.stringify(["periods", key]), value: JSON.stringify(period) });
    }
    (device.history?.daily ?? []).forEach((day: unknown, index: number) => {
      rows.push({ name, part: JSON.stringify(["history", "daily", index]), value: JSON.stringify(day) });
    });
  }
  rows.push({ name: JSON.stringify(["fixedRanges", "aipc"]), part: "[]", value: "{}" });
  return rows.reverse();
}

test("rebuildHubRecords restores the original hub from split records", async () => {
  const hub = await loadHub();
  assert.deepEqual(rebuildHubRecords(splitLikeTokenMonitor(hub)), { ...(hub as object), fixedRanges: { aipc: {} } });
});

test("rebuildHubRecords skips prototype keys and broken rows", () => {
  const rebuilt = rebuildHubRecords([
    { name: "[]", part: "[]", value: '{"devices":{}}' },
    { name: '["__proto__"]', part: '["polluted"]', value: "true" },
    { name: '["devices","x"]', part: "[]", value: "{not json" },
  ]);
  assert.deepEqual(rebuilt, { devices: {} });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("reader prefers hub-devices.sqlite (Token Monitor 0.109+) over the old JSON", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "tm-sqlite-"));
  const db = new DatabaseSync(path.join(dir, "hub-devices.sqlite"));
  db.exec("CREATE TABLE hub_records(name TEXT NOT NULL, part TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(name, part))");
  const insert = db.prepare("INSERT INTO hub_records VALUES (?, ?, ?)");
  for (const row of splitLikeTokenMonitor(await loadHub())) insert.run(row.name, row.part, row.value);
  db.close();
  await writeFile(path.join(dir, "hub-devices.json"), JSON.stringify({ devices: {} }));
  await writeFile(path.join(dir, "settings.json"), JSON.stringify({ deviceId: "aipc" }));
  const snapshot = createTokenMonitorReader({ dir, now: () => NOW }).poll();
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.tools[0]?.id, "codex");
  assert.equal(snapshot.tools[0]?.fiveHourPercent, 82);
});

test("reader reports unavailable when hub-devices.sqlite is unreadable", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "tm-badsqlite-"));
  await writeFile(path.join(dir, "hub-devices.sqlite"), "not a database");
  await writeFile(path.join(dir, "hub-devices.json"), await readFile(FIXTURE_URL));
  const snapshot = createTokenMonitorReader({ dir, now: () => NOW }).poll();
  assert.equal(snapshot.available, false);
});
