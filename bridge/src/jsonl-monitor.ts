import { readdir, stat, open } from "node:fs/promises";
import path from "node:path";
import type { BridgeEvent, BridgeSource } from "./event-model.js";
import { normalizeBridgeEvent } from "./event-model.js";
import { normalizeUsageWindow, type BridgeStatus, type UsageWindow } from "./model.js";

const JSONL_STATUS: Record<string, BridgeStatus> = {
  "event_msg:task_started": "working",
  "event_msg:user_message": "working",
  "response_item:function_call": "working",
  "response_item:custom_tool_call": "working",
  "response_item:web_search_call": "working",
  "event_msg:context_compacted": "working",
  "event_msg:task_complete": "done",
  "event_msg:turn_aborted": "idle",
};

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
/** 首行 session_meta 实测约 23–29KB（含系统指令），留足余量；超过即放弃，不影响状态。 */
const MAX_HEAD_BYTES = 1024 * 1024;
const HEAD_CHUNK_BYTES = 64 * 1024;
/**
 * 全量遍历会话目录的间隔。~/.codex/sessions 只增不减（本机 2026-12 已 700+ 文件），
 * 每 1.2s 全量 stat 一次约 70–80ms 且随文件数线性增长。平时只看“当前文件 + 根目录 +
 * 今天/昨天的日期目录”，全量遍历降到每分钟一次，用来发现被恢复（resume）的旧会话。
 */
const DEFAULT_FULL_SCAN_MS = 60_000;
const ALLOWED_DURATIONS = new Set([300, 10080]);

export interface JsonlMonitorOptions {
  sessionsRoot: string;
  salt: string;
  now?: () => number;
  maxBytes?: number;
  fullScanIntervalMs?: number;
}

export interface JsonlMonitor {
  poll(): Promise<BridgeEvent[]>;
  currentFile(): string | null;
  close(): void;
}

interface Cursor {
  path: string;
  offset: number;
  partial: string;
}

interface SessionMeta {
  sessionId: string;
  cwd: string;
  model?: string;
  contextPercent?: number;
  usage?: UsageWindow[];
  lastStatus: BridgeStatus;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function listJsonlFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  }
  await walk(root);
  return out;
}

interface FileInfo {
  path: string;
  mtimeMs: number;
  size: number;
}

/** 只列一层目录里的 .jsonl，目录不存在时返回空。 */
async function listJsonlShallow(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

async function newestOf(files: Iterable<string>): Promise<FileInfo | null> {
  let best: FileInfo | null = null;
  for (const file of files) {
    try {
      const info = await stat(file);
      if (!info.isFile()) continue;
      if (!best || info.mtimeMs > best.mtimeMs) {
        best = { path: file, mtimeMs: info.mtimeMs, size: info.size };
      }
    } catch {
      // skip disappearing files
    }
  }
  return best;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Codex 会话按 YYYY/MM/DD 分目录（文件名为本地时间）。取今天、昨天的本地与 UTC 日期目录，
 * 覆盖跨零点与时区差。
 */
function recentDateDirs(root: string, nowMs: number): string[] {
  const dirs = new Set<string>();
  for (const offset of [0, 1]) {
    const d = new Date(nowMs - offset * 86_400_000);
    dirs.add(path.join(root, String(d.getFullYear()), pad2(d.getMonth() + 1), pad2(d.getDate())));
    dirs.add(path.join(root, String(d.getUTCFullYear()), pad2(d.getUTCMonth() + 1), pad2(d.getUTCDate())));
  }
  return [...dirs];
}

function parseTime(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return fallback;
}

function looksLikeUsageWindow(item: unknown): boolean {
  const rec = asRecord(item);
  return finiteDurationOrUsed(rec);
}

function finiteDurationOrUsed(rec: Record<string, unknown>): boolean {
  return typeof rec.windowDurationMins === "number" || typeof rec.usedPercent === "number"
    || typeof rec.window_minutes === "number" || typeof rec.used_percent === "number";
}

function officialLimitWindows(rec: Record<string, unknown>): unknown[] {
  const windows: unknown[] = [];
  for (const key of ["primary", "secondary"]) {
    const item = rec[key];
    if (item && typeof item === "object" && !Array.isArray(item) && looksLikeUsageWindow(item)) {
      windows.push(item);
    }
  }
  return windows;
}

function findRateLimits(node: unknown): unknown[] {
  if (Array.isArray(node)) {
    if (node.some(looksLikeUsageWindow)) return node;
    for (const item of node) {
      const found = findRateLimits(item);
      if (found.length) return found;
    }
    return [];
  }
  const rec = asRecord(node);
  if (Array.isArray(rec.rate_limits)) return rec.rate_limits;
  if (Array.isArray(rec.rateLimits)) return rec.rateLimits;
  const nested = rec.rate_limits ?? rec.rateLimits;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const official = officialLimitWindows(asRecord(nested));
    if (official.length) return official;
  }
  const self = officialLimitWindows(rec);
  if (self.length) return self;
  for (const value of Object.values(rec)) {
    if (value && typeof value === "object") {
      const found = findRateLimits(value);
      if (found.length) return found;
    }
  }
  return [];
}

function extractUsage(tokenCountPayload: Record<string, unknown>): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const raw of findRateLimits(tokenCountPayload)) {
    const window = normalizeUsageWindow(raw);
    if (window && ALLOWED_DURATIONS.has(window.windowDurationMins)) windows.push(window);
  }
  windows.sort((a, b) => a.windowDurationMins - b.windowDurationMins);
  return windows;
}

function extractContextPercent(tokenCountPayload: Record<string, unknown>): number | undefined {
  const info = asRecord(tokenCountPayload.info);
  const usage = asRecord(info.last_token_usage ?? tokenCountPayload.last_token_usage);
  const total = usage.total_tokens;
  const window = info.model_context_window ?? tokenCountPayload.model_context_window;
  if (typeof total !== "number" || typeof window !== "number" || !Number.isFinite(total) || !Number.isFinite(window) || window <= 0) {
    return undefined;
  }
  return Math.max(0, Math.min(100, Math.round((total / window) * 100)));
}

function keyFor(type: string, payloadType: string): string {
  return `${type}:${payloadType}`;
}

function toEvent(
  source: BridgeSource,
  status: BridgeStatus,
  event: string,
  at: number,
  meta: SessionMeta,
  salt: string,
  extra: Record<string, unknown> = {},
): BridgeEvent {
  return normalizeBridgeEvent({
    status,
    event,
    at,
    session_id: meta.sessionId,
    cwd: meta.cwd,
    model: meta.model,
    contextPercent: meta.contextPercent,
    usage: meta.usage,
    ...extra,
  }, source, at, salt);
}

function parseRecord(raw: unknown, meta: SessionMeta, salt: string, nowMs: number): BridgeEvent | null {
  const rec = asRecord(raw);
  const type = typeof rec.type === "string" ? rec.type : "";
  const payload = asRecord(rec.payload);
  const payloadType = typeof payload.type === "string" ? payload.type : "";
  const at = parseTime(rec.timestamp, nowMs);

  if (type === "session_meta") {
    if (typeof payload.id === "string") meta.sessionId = payload.id;
    if (typeof payload.cwd === "string") meta.cwd = payload.cwd;
    return null;
  }
  if (type === "turn_context") {
    if (typeof payload.model === "string") meta.model = payload.model;
    return null;
  }
  if (type === "event_msg" && payloadType === "token_count") {
    const contextPercent = extractContextPercent(payload);
    if (contextPercent !== undefined) meta.contextPercent = contextPercent;
    const usage = extractUsage(payload);
    if (usage.length) meta.usage = usage;
    return toEvent("jsonl", meta.lastStatus, "event_msg:token_count", at, meta, salt);
  }

  // 用户消息只用来判定状态，正文（含首行）一律不读取、不转发。
  if (type === "response_item" && payloadType === "message" && payload.role === "user") {
    meta.lastStatus = "working";
    return toEvent("jsonl", "working", "event_msg:user_message", at, meta, salt);
  }

  const mapped = JSONL_STATUS[keyFor(type, payloadType)];
  if (!mapped) return null;
  meta.lastStatus = mapped;
  const extra: Record<string, unknown> = {};
  if (type === "response_item" && typeof payload.name === "string") extra.tool_name = payload.name;
  if (payloadType === "web_search_call") extra.tool_name = "web_search";
  return toEvent("jsonl", mapped, keyFor(type, payloadType), at, meta, salt, extra);
}

function splitLines(chunk: string, partial: string): { lines: string[]; partial: string } {
  const text = partial + chunk;
  const parts = text.split(/\r?\n/);
  const nextPartial = parts.pop() ?? "";
  return { lines: parts, partial: nextPartial };
}

export function createJsonlMonitor(options: JsonlMonitorOptions): JsonlMonitor {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const now = options.now ?? (() => Date.now());
  const fullScanIntervalMs = options.fullScanIntervalMs ?? DEFAULT_FULL_SCAN_MS;
  let lastFullScanAt: number | null = null;
  let fullScanBest: FileInfo | null = null;
  let cursor: Cursor | null = null;
  let current: string | null = null;
  // 会话信息按文件独立：切换文件时重置，避免把上一个文件的会话 ID / 项目带到新文件。
  let meta: SessionMeta = { sessionId: "", cwd: "", lastStatus: "idle" };
  let closed = false;

  async function readSlice(filePath: string, start: number, length: number): Promise<Buffer> {
    const handle = await open(filePath, "r");
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  /** 读文件首行（session_meta）。只读到第一个换行，最多 MAX_HEAD_BYTES。 */
  async function readFirstLine(filePath: string): Promise<string | null> {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < MAX_HEAD_BYTES) {
      const buf = await readSlice(filePath, total, Math.min(HEAD_CHUNK_BYTES, MAX_HEAD_BYTES - total));
      if (buf.length === 0) return null;
      const newline = buf.indexOf(0x0a);
      if (newline >= 0) {
        chunks.push(buf.subarray(0, newline));
        return Buffer.concat(chunks).toString("utf8");
      }
      chunks.push(buf);
      total += buf.length;
    }
    return null;
  }

  async function attach(filePath: string, size: number): Promise<BridgeEvent[]> {
    meta = { sessionId: "", cwd: "", lastStatus: "idle" };
    const start = Math.max(0, size - maxBytes);
    if (start > 0) {
      // 大文件只读尾部，会截掉首行 session_meta；单独读回以保留会话身份与项目名。
      try {
        const head = await readFirstLine(filePath);
        const parsed = head ? JSON.parse(head) as unknown : null;
        if (asRecord(parsed).type === "session_meta") parseRecord(parsed, meta, options.salt, now());
      } catch {
        // 首行损坏或过长：退化为无会话身份，状态仍可用
      }
    }
    const buf = await readSlice(filePath, start, Math.min(maxBytes, size - start));
    let text = buf.toString("utf8");
    if (start > 0) {
      const newline = text.indexOf("\n");
      text = newline >= 0 ? text.slice(newline + 1) : "";
    }
    const split = splitLines(text, "");
    cursor = { path: filePath, offset: size, partial: split.partial };
    current = filePath;
    const events: BridgeEvent[] = [];
    for (const line of split.lines) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const event = parseRecord(parsed, meta, options.salt, now());
      if (event) events.push(event);
    }
    return events;
  }

  async function findNewest(): Promise<FileInfo | null> {
    const clock = now();
    if (lastFullScanAt === null || clock - lastFullScanAt >= fullScanIntervalMs || clock < lastFullScanAt) {
      lastFullScanAt = clock;
      fullScanBest = await newestOf(await listJsonlFiles(options.sessionsRoot));
      return fullScanBest;
    }
    const candidates = new Set<string>(await listJsonlShallow(options.sessionsRoot));
    for (const dir of recentDateDirs(options.sessionsRoot, clock)) {
      for (const file of await listJsonlShallow(dir)) candidates.add(file);
    }
    if (cursor) candidates.add(cursor.path);
    if (fullScanBest) candidates.add(fullScanBest.path);
    return newestOf(candidates);
  }

  return {
    async poll() {
      if (closed) return [];
      const newest = await findNewest();
      if (!newest) {
        cursor = null;
        current = null;
        return [];
      }
      try {
        if (!cursor || cursor.path !== newest.path || newest.size < cursor.offset) {
          return await attach(newest.path, newest.size);
        }
        if (newest.size === cursor.offset && !cursor.partial) return [];
        const length = Math.min(maxBytes, Math.max(0, newest.size - cursor.offset));
        const buf = length > 0 ? await readSlice(newest.path, cursor.offset, length) : Buffer.alloc(0);
        const split = splitLines(buf.toString("utf8"), cursor.partial);
        cursor = { path: newest.path, offset: newest.size, partial: split.partial };
        current = newest.path;
        const events: BridgeEvent[] = [];
        for (const line of split.lines) {
          if (!line.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          const event = parseRecord(parsed, meta, options.salt, now());
          if (event) events.push(event);
        }
        return events;
      } catch {
        return [];
      }
    },
    currentFile: () => current,
    close() {
      closed = true;
    },
  };
}

export { JSONL_STATUS };
