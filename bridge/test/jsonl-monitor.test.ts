import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, writeFile, appendFile, mkdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonlMonitor } from "../src/jsonl-monitor.js";
import { hashIdentifier } from "../src/event-model.js";

const fixtures = path.dirname(fileURLToPath(import.meta.url));

const SENTINELS = ["Add the clock", "DO_NOT_LEAK_PROMPT", "DO_NOT_LEAK_ARGS", "DO_NOT_LEAK_REPLY", "raw-session", "C:\\Users"];

test("emits project, context, and usage without sentinel fields", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "codex-jsonl-"));
  await copyFile(path.join(fixtures, "fixtures", "session-sample.jsonl"), path.join(dir, "session.jsonl"));
  const monitor = createJsonlMonitor({ sessionsRoot: dir, salt: "test-salt" });
  const events = await monitor.poll();
  const serialized = JSON.stringify(events);
  for (const banned of SENTINELS) {
    assert.equal(serialized.includes(banned), false, `must not contain ${banned}`);
  }
  assert.ok(events.some((event) => event.project === "project"));
  assert.ok(events.some((event) => event.contextPercent === 25));
  const withUsage = events.find((event) => event.usage && event.usage.length >= 2);
  assert.ok(withUsage);
  assert.ok(withUsage.usage?.some((w) => w.windowDurationMins === 300 && w.remainingPercent === 80));
  assert.ok(withUsage.usage?.some((w) => w.windowDurationMins === 10080 && w.remainingPercent === 40));
  assert.equal(events.at(-1)?.status, "done");
  monitor.close();
});

test("tolerates partial final lines and later appended records", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "codex-jsonl-partial-"));
  const file = path.join(dir, "session.jsonl");
  await writeFile(file, [
    `{"timestamp":"2026-09-18T00:00:00Z","type":"session_meta","payload":{"id":"raw-session","cwd":"C:\\\\Users\\\\me\\\\project"}}`,
    `{"timestamp":"2026-09-18T00:00:01Z","type":"event_msg","payload":{"type":"user_message","message":"Add the clock\\nDO_NOT_LEAK_PROMPT"}}`,
    `{"timestamp":"2026-09-18T00:00:02Z","type":"event_msg","payload":{"type":"task_started"}`,
  ].join("\n"));
  const monitor = createJsonlMonitor({ sessionsRoot: dir, salt: "test-salt" });
  const first = await monitor.poll();
  assert.ok(first.some((event) => event.event === "event_msg:user_message"));
  assert.equal(first.some((event) => event.event === "event_msg:task_started"), false);
  await appendFile(file, "}\n");
  const second = await monitor.poll();
  assert.ok(second.some((event) => event.event === "event_msg:task_started"));
  // 用户消息首行也不得进入事件
  assert.equal(JSON.stringify([...first, ...second]).includes("Add the clock"), false);
  monitor.close();
});

test("reads official primary/secondary rate_limits objects", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "codex-jsonl-official-"));
  const file = path.join(dir, "session.jsonl");
  await writeFile(file, [
    `{"timestamp":"2026-09-20T00:00:00Z","type":"session_meta","payload":{"id":"raw-session","cwd":"C:\\\\Users\\\\me\\\\project"}}`,
    `{"timestamp":"2026-09-20T00:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"model_context_window":258400,"last_token_usage":{"total_tokens":38927}},"rate_limits":{"limit_id":"codex","primary":{"used_percent":31,"window_minutes":300,"resets_at":1789885315},"secondary":{"used_percent":84,"window_minutes":10080,"resets_at":1790226883}}}}`,
    `{"timestamp":"2026-09-20T00:00:02Z","type":"event_msg","payload":{"type":"task_complete"}}`,
  ].join("\n"), "utf8");
  const monitor = createJsonlMonitor({ sessionsRoot: dir, salt: "test-salt" });
  const events = await monitor.poll();
  const withUsage = events.find((event) => event.usage && event.usage.length >= 2);
  assert.ok(withUsage);
  assert.ok(withUsage.usage?.some((w) => w.windowDurationMins === 300 && w.remainingPercent === 69));
  assert.ok(withUsage.usage?.some((w) => w.windowDurationMins === 10080 && w.remainingPercent === 16));
  monitor.close();
});

test("incremental poll only reads appended bytes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "codex-jsonl-inc-"));
  const file = path.join(dir, "session.jsonl");
  await writeFile(file, `{"timestamp":"2026-09-18T00:00:00Z","type":"session_meta","payload":{"id":"raw-session","cwd":"C:\\\\Users\\\\me\\\\project"}}\n{"timestamp":"2026-09-18T00:00:01Z","type":"event_msg","payload":{"type":"task_started"}}\n`, "utf8");
  const monitor = createJsonlMonitor({ sessionsRoot: dir, salt: "test-salt" });
  const first = await monitor.poll();
  assert.equal(first.at(-1)?.status, "working");
  await appendFile(file, `{"timestamp":"2026-09-18T00:00:05Z","type":"event_msg","payload":{"type":"task_complete","last_agent_message":"DO_NOT_LEAK_REPLY"}}\n`);
  const second = await monitor.poll();
  assert.equal(second.length, 1);
  assert.equal(second[0].status, "done");
  assert.equal(JSON.stringify(second).includes("DO_NOT_LEAK_REPLY"), false);
  monitor.close();
});

const jsonl = (...records: unknown[]) => records.map((r) => `${JSON.stringify(r)}\n`).join("");

test("files larger than the tail window keep their session identity and project", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "codex-jsonl-big-"));
  const file = path.join(dir, "session.jsonl");
  const filler = Array.from({ length: 200 }, () => ({ type: "response_item", payload: { type: "reasoning", text: "x".repeat(1000) } }));
  await writeFile(file, jsonl(
    { timestamp: "2026-09-18T00:00:00Z", type: "session_meta", payload: { id: "raw-session", cwd: String.raw`C:\Users\me\big-project`, instructions: "i".repeat(30_000) } },
    ...filler,
    { timestamp: "2026-09-18T00:00:05Z", type: "event_msg", payload: { type: "task_started" } },
  ), "utf8");
  const monitor = createJsonlMonitor({ sessionsRoot: dir, salt: "test-salt", maxBytes: 64 * 1024 });
  const events = await monitor.poll();
  const last = events.at(-1);
  assert.equal(last?.status, "working");
  assert.equal(last?.sessionKey, hashIdentifier("test-salt", "raw-session"));
  assert.equal(last?.project, "big-project");
  assert.equal(JSON.stringify(events).includes("raw-session"), false);
  monitor.close();
});

test("switching to a new file does not inherit the previous session identity", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "codex-jsonl-switch-"));
  const a = path.join(dir, "a.jsonl");
  await writeFile(a, jsonl(
    { timestamp: "2026-09-18T00:00:00Z", type: "session_meta", payload: { id: "session-a", cwd: "C:/x/alpha" } },
    { timestamp: "2026-09-18T00:00:01Z", type: "event_msg", payload: { type: "task_started" } },
  ));
  const monitor = createJsonlMonitor({ sessionsRoot: dir, salt: "s" });
  const first = await monitor.poll();
  assert.equal(first.at(-1)?.sessionKey, hashIdentifier("s", "session-a"));
  assert.equal(first.at(-1)?.project, "alpha");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const b = path.join(dir, "b.jsonl");
  await writeFile(b, jsonl({ timestamp: "2026-09-18T00:01:00Z", type: "event_msg", payload: { type: "task_started" } }));
  const events = await monitor.poll();
  assert.equal(monitor.currentFile(), b);
  assert.notEqual(events.at(-1)?.sessionKey, hashIdentifier("s", "session-a"));
  assert.equal(events.at(-1)?.project, "");
  monitor.close();
});

function dateDir(root: string, ms: number): string {
  const d = new Date(ms);
  const p2 = (n: number) => String(n).padStart(2, "0");
  return path.join(root, String(d.getFullYear()), p2(d.getMonth() + 1), p2(d.getDate()));
}

test("a new session in today's date directory is picked up without a full scan", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-jsonl-dated-"));
  let clock = Date.now();
  const old = path.join(root, "2025", "01", "01");
  await mkdir(old, { recursive: true });
  await writeFile(path.join(old, "old.jsonl"), jsonl({ timestamp: "2025-01-01T00:00:00Z", type: "event_msg", payload: { type: "task_complete" } }));
  const monitor = createJsonlMonitor({ sessionsRoot: root, salt: "s", now: () => clock, fullScanIntervalMs: 60_000 });
  await monitor.poll();
  assert.equal(monitor.currentFile(), path.join(old, "old.jsonl"));
  const today = dateDir(root, clock);
  await mkdir(today, { recursive: true });
  const fresh = path.join(today, "fresh.jsonl");
  await writeFile(fresh, jsonl({ timestamp: new Date(clock).toISOString(), type: "event_msg", payload: { type: "task_started" } }));
  clock += 1_000;
  const events = await monitor.poll();
  assert.equal(monitor.currentFile(), fresh);
  assert.equal(events.at(-1)?.status, "working");
  monitor.close();
});

test("a resumed session in an old date directory is found by the periodic full scan", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-jsonl-resume-"));
  let clock = Date.now();
  const oldDir = path.join(root, "2025", "01", "01");
  const today = dateDir(root, clock);
  await mkdir(oldDir, { recursive: true });
  await mkdir(today, { recursive: true });
  const resumed = path.join(oldDir, "resumed.jsonl");
  const current = path.join(today, "current.jsonl");
  await writeFile(resumed, jsonl({ timestamp: "2025-01-01T00:00:00Z", type: "event_msg", payload: { type: "task_complete" } }));
  await writeFile(current, jsonl({ timestamp: new Date(clock).toISOString(), type: "event_msg", payload: { type: "task_complete" } }));
  const t = clock / 1000;
  await utimes(resumed, t - 3600, t - 3600);
  await utimes(current, t - 60, t - 60);
  const monitor = createJsonlMonitor({ sessionsRoot: root, salt: "s", now: () => clock, fullScanIntervalMs: 60_000 });
  await monitor.poll();
  assert.equal(monitor.currentFile(), current);
  // 旧会话被恢复：写入旧日期目录里的文件
  await appendFile(resumed, jsonl({ timestamp: new Date(clock).toISOString(), type: "event_msg", payload: { type: "task_started" } }));
  await utimes(resumed, t, t);
  clock += 5_000;
  await monitor.poll();
  assert.equal(monitor.currentFile(), current, "fast path only looks at recent directories");
  clock += 60_000;
  const events = await monitor.poll();
  assert.equal(monitor.currentFile(), resumed);
  assert.equal(events.at(-1)?.status, "working");
  monitor.close();
});
