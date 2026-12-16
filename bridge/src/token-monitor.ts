import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const TOP_N = 8;
const STALE_AFTER_MS = 12 * 60 * 1000;
const RATE_IDLE_AFTER_MS = 20_000;
// Token Monitor 对 Claude 等工具的当日 token 是隔一阵批量刷新的，实测连续工作时两次刷新可隔 ~125 秒；
// 保持 60 秒会让副屏在 WORKING / IDLE 间来回跳，故放宽到 3 分钟。
const ACTIVE_TOOL_IDLE_AFTER_MS = 180_000;
// 每工具速率（鱼速用）：当日 token 在最近 5 分钟内的增量 ÷ 固定 5 分钟。Token Monitor 批量刷新，
// 窗口太短会忽快忽慢；分母固定，桥接刚启动、历史不足时只会偏低，不会冲出尖峰。
const TOOL_RATE_WINDOW_MS = 5 * 60_000;
const CLIENT_TO_LIMIT: Record<string, string> = {
  droid: "factory",
  micode: "mimo",
  zcode: "zai",
  qodercn: "qoder",
};

export interface TokenMonitorTotals {
  tokens: number;
  costUsd: number;
}

export interface TokenMonitorTool {
  id: string;
  rank: number;
  /** 圆环上下半圆与鱼标签用：只认 5 小时（300 分钟 / session）和 7 天（10080 分钟 / weekly）。 */
  fiveHourPercent: number | null;
  sevenDayPercent: number | null;
  /** 5 小时 / 7 天窗口的重置时间（epoch 秒，整数）；没有对应窗口或时间时为 null。圆环旁倒计时用。 */
  fiveHourResetsAt: number | null;
  sevenDayResetsAt: number | null;
  todayTokens: number | null;
  /** 最近 5 分钟平均每分钟 token（整数）；历史不足时偏低，没有增长为 0。 */
  tokensPerMin: number | null;
}

export interface TokenMonitorSnapshot {
  available: boolean;
  stale: boolean;
  updatedAt: number;
  activeToolId: string | null;
  tools: TokenMonitorTool[];
  rate: { tokensPerMin: number | null; idle: boolean };
  today: TokenMonitorTotals | null;
  last7: TokenMonitorTotals | null;
  allTime: TokenMonitorTotals | null;
}

export interface TokenMonitorRateState {
  tokens: number;
  atMs: number;
  tokensPerMin: number | null;
}

export interface TokenMonitorActivityState {
  todayByTool: Record<string, number>;
  activeToolId: string | null;
  activeAtMs: number | null;
  /** 最近 TOOL_RATE_WINDOW_MS 内的采样（含窗口外最近一条作基准），按时间升序。 */
  history?: { atMs: number; byTool: Record<string, number> }[];
}

export const EMPTY_TOKEN_MONITOR: TokenMonitorSnapshot = {
  available: false,
  stale: true,
  updatedAt: 0,
  activeToolId: null,
  tools: [],
  rate: { tokensPerMin: null, idle: true },
  today: null,
  last7: null,
  allTime: null,
};

export function defaultTokenMonitorDir(): string {
  const roaming = process.env.APPDATA || path.join(homedir(), "AppData", "Roaming");
  return path.join(roaming, "Token Monitor");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function parseTimeMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function safeId(value: unknown): string | null {
  const id = String(value || "").trim().toLowerCase();
  if (!id || id.length > 24) return null;
  if (!/^[a-z][a-z0-9_-]*$/.test(id)) return null;
  return id;
}

function windowMinutesOf(window: Record<string, unknown>): number | null {
  return finiteNumber(window.windowMinutes ?? window.window_minutes);
}

function isFiveHourWindow(window: Record<string, unknown>): boolean {
  const minutes = windowMinutesOf(window);
  if (minutes === 300) return true;
  if (minutes !== null) return false;
  return String(window.kind || "").trim().toLowerCase() === "session";
}

function isSevenDayWindow(window: Record<string, unknown>): boolean {
  const minutes = windowMinutesOf(window);
  if (minutes === 10080) return true;
  if (minutes !== null) return false;
  return String(window.kind || "").trim().toLowerCase() === "weekly";
}

function quotaWindow(
  account: Record<string, unknown> | null,
  match: (window: Record<string, unknown>) => boolean,
): { percent: number; resetsAt: number | null } | null {
  if (!account) return null;
  const windows = Array.isArray(account.windows) ? account.windows : [];
  for (const raw of windows) {
    const window = asRecord(raw);
    if (!window || window.showMeter === false) continue;
    if (!match(window)) continue;
    const remaining = finiteNumber(window.remainingPercent);
    if (remaining === null) continue;
    const resetMs = parseTimeMs(window.resetsAt);
    return { percent: clampPercent(remaining), resetsAt: resetMs === null ? null : Math.floor(resetMs / 1000) };
  }
  return null;
}

function periodTotals(period: unknown): TokenMonitorTotals | null {
  const record = asRecord(period);
  if (!record) return null;
  const tokens = finiteNumber(record.totalTokens ?? record.tokens);
  const costUsd = finiteNumber(record.costUsd ?? record.cost);
  if (tokens === null || tokens < 0) return null;
  return { tokens, costUsd: costUsd === null || costUsd < 0 ? 0 : costUsd };
}

function addTotals(a: TokenMonitorTotals | null, b: TokenMonitorTotals | null): TokenMonitorTotals | null {
  if (!a) return b;
  if (!b) return a;
  return { tokens: a.tokens + b.tokens, costUsd: a.costUsd + b.costUsd };
}

function mergeClients(into: Map<string, number>, add: Map<string, number>): void {
  for (const [id, tokens] of add) {
    into.set(id, (into.get(id) ?? 0) + tokens);
  }
}

function deviceTodayKey(device: Record<string, unknown>, nowMs: number): string {
  const periodWindows = asRecord(device.periodWindows);
  if (typeof periodWindows?.today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(periodWindows.today)) {
    return periodWindows.today;
  }
  const updatedMs = parseTimeMs(device.updatedAt) ?? parseTimeMs(device.receivedAt) ?? nowMs;
  return dateKeyUtc(updatedMs);
}

function clientTotals(period: unknown): Map<string, number> {
  const out = new Map<string, number>();
  const clients = asRecord(asRecord(period)?.clients);
  if (!clients) return out;
  for (const [rawId, rawValue] of Object.entries(clients)) {
    const id = safeId(rawId);
    const tokens = finiteNumber(rawValue);
    if (!id || tokens === null || tokens < 0) continue;
    out.set(id, tokens);
  }
  return out;
}

function dateKeyUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function last7Keys(todayKey: string): Set<string> {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayKey);
  if (!match) return new Set([todayKey]);
  const utc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const keys = new Set<string>();
  for (let i = 0; i < 7; i += 1) {
    keys.add(dateKeyUtc(utc - i * 86400000));
  }
  return keys;
}

function sumDaily(history: unknown, todayKey: string): TokenMonitorTotals | null {
  const daily = asRecord(history)?.daily;
  if (!Array.isArray(daily)) return null;
  const want = last7Keys(todayKey);
  let tokens = 0;
  let costUsd = 0;
  let matched = false;
  for (const row of daily) {
    const record = asRecord(row);
    if (!record) continue;
    const date = typeof record.date === "string" ? record.date : "";
    if (!want.has(date)) continue;
    const rowTokens = finiteNumber(record.tokens ?? record.totalTokens);
    const rowCost = finiteNumber(record.cost ?? record.costUsd) ?? 0;
    if (rowTokens === null || rowTokens < 0) continue;
    tokens += rowTokens;
    costUsd += rowCost;
    matched = true;
  }
  return matched ? { tokens, costUsd } : null;
}

function pickAccount(accounts: Record<string, unknown>[]): Record<string, unknown> | null {
  if (accounts.length === 0) return null;
  const ranked = [...accounts].sort((a, b) => {
    const aOk = String(a.status || "") === "ok" ? 0 : 1;
    const bOk = String(b.status || "") === "ok" ? 0 : 1;
    if (aOk !== bOk) return aOk - bOk;
    const aAt = parseTimeMs(a.updatedAt) ?? 0;
    const bAt = parseTimeMs(b.updatedAt) ?? 0;
    return bAt - aAt;
  });
  return ranked[0] ?? null;
}

function nextRate(
  previous: TokenMonitorRateState | null,
  tokens: number,
  nowMs: number,
): { snapshot: TokenMonitorSnapshot["rate"]; state: TokenMonitorRateState } {
  if (!previous) {
    return {
      snapshot: { tokensPerMin: null, idle: true },
      state: { tokens, atMs: nowMs, tokensPerMin: null },
    };
  }
  if (tokens < previous.tokens) {
    return {
      snapshot: { tokensPerMin: null, idle: true },
      state: { tokens, atMs: nowMs, tokensPerMin: null },
    };
  }
  const dtMs = nowMs - previous.atMs;
  if (dtMs <= 0) {
    return {
      snapshot: { tokensPerMin: previous.tokensPerMin, idle: previous.tokensPerMin === null },
      state: previous,
    };
  }
  const delta = tokens - previous.tokens;
  if (delta > 0 && dtMs >= 1000) {
    const tokensPerMin = delta / (dtMs / 60_000);
    return {
      snapshot: { tokensPerMin, idle: false },
      state: { tokens, atMs: nowMs, tokensPerMin },
    };
  }
  const idle = nowMs - previous.atMs >= RATE_IDLE_AFTER_MS || previous.tokensPerMin === null;
  return {
    snapshot: { tokensPerMin: idle ? null : previous.tokensPerMin, idle },
    state: {
      tokens,
      atMs: previous.atMs,
      tokensPerMin: idle ? null : previous.tokensPerMin,
    },
  };
}

function nextActiveTool(
  previous: TokenMonitorActivityState | null,
  todayByTool: Map<string, number>,
  nowMs: number,
): { activeToolId: string | null; state: TokenMonitorActivityState } {
  const current = Object.fromEntries(todayByTool);
  let activeToolId: string | null = null;
  let activeAtMs: number | null = null;

  if (previous) {
    let largestDelta = 0;
    for (const [id, tokens] of todayByTool) {
      const before = previous.todayByTool[id];
      const delta = before === undefined ? 0 : tokens - before;
      if (delta > largestDelta) {
        largestDelta = delta;
        activeToolId = id;
      }
    }
    if (activeToolId !== null) {
      activeAtMs = nowMs;
    } else if (
      previous.activeToolId !== null
      && previous.activeAtMs !== null
      && nowMs - previous.activeAtMs < ACTIVE_TOOL_IDLE_AFTER_MS
    ) {
      activeToolId = previous.activeToolId;
      activeAtMs = previous.activeAtMs;
    }
  }

  // 保留窗口内的采样，外加窗口外最近一条作为基准
  const history = [...(previous?.history ?? []), { atMs: nowMs, byTool: current }];
  while (history.length > 1 && history[1].atMs <= nowMs - TOOL_RATE_WINDOW_MS) history.shift();

  return {
    activeToolId,
    state: { todayByTool: current, activeToolId, activeAtMs, history },
  };
}

/** 某工具在速率窗口内的平均每分钟 token；跨日清零（当日值变小）时只算清零之后的增长。 */
export function toolTokensPerMin(state: TokenMonitorActivityState | null, id: string): number | null {
  const history = state?.history;
  if (!history || history.length === 0) return null;
  // 当日还没用过的工具不在数据里：有采样历史时按 0 处理，否则设备会退回全机速率
  let growth = 0;
  for (let i = 1; i < history.length; i += 1) {
    const before = history[i - 1].byTool[id];
    const after = history[i].byTool[id];
    if (before === undefined || after === undefined) continue;
    if (after > before) growth += after - before;
  }
  return Math.round(growth / (TOOL_RATE_WINDOW_MS / 60_000));
}

export function projectTokenMonitor(
  hub: unknown,
  settings: unknown,
  nowMs: number,
  rateState: TokenMonitorRateState | null = null,
  activityState: TokenMonitorActivityState | null = null,
  /** 只上榜这些工具（id 小写）；为空或不传表示全部。底部 TODAY / 7D / ALL 与速率仍是全机合计。 */
  include: readonly string[] | null = null,
): {
  snapshot: TokenMonitorSnapshot;
  rateState: TokenMonitorRateState | null;
  activityState: TokenMonitorActivityState | null;
} {
  const root = asRecord(hub);
  const devices = asRecord(root?.devices);
  if (!devices || Object.keys(devices).length === 0) {
    return { snapshot: EMPTY_TOKEN_MONITOR, rateState, activityState };
  }
  const wantedId = safeId(asRecord(settings)?.deviceId ?? asRecord(settings)?.lastPostedDeviceId);
  const deviceList = Object.values(devices)
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null);
  const localDevice = asRecord(wantedId ? devices[wantedId] : null) ?? deviceList[0];
  if (!localDevice || deviceList.length === 0) return { snapshot: EMPTY_TOKEN_MONITOR, rateState, activityState };

  // Token Monitor 首页 TOTAL TOKENS 是全部设备加总；额度环仍用本机账号。
  let allTime: TokenMonitorTotals | null = null;
  let today: TokenMonitorTotals | null = null;
  let last7: TokenMonitorTotals | null = null;
  const allTimeClients = new Map<string, number>();
  const todayClients = new Map<string, number>();
  let updatedMs = 0;
  for (const item of deviceList) {
    const periods = asRecord(item.periods);
    const deviceToday = periodTotals(periods?.today);
    allTime = addTotals(allTime, periodTotals(periods?.allTime));
    today = addTotals(today, deviceToday);
    last7 = addTotals(last7, sumDaily(item.history, deviceTodayKey(item, nowMs)) ?? deviceToday);
    mergeClients(allTimeClients, clientTotals(periods?.allTime));
    mergeClients(todayClients, clientTotals(periods?.today));
    updatedMs = Math.max(
      updatedMs,
      parseTimeMs(item.updatedAt) ?? parseTimeMs(item.receivedAt) ?? 0,
    );
  }

  const allowed = include && include.length > 0 ? new Set(include.map((id) => id.toLowerCase())) : null;
  const isAllowed = (id: string) => allowed === null || allowed.has(id);
  const ranked = [...allTimeClients.entries()]
    .filter(([id]) => isAllowed(id))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_N);

  const limitAccounts = new Map<string, Record<string, unknown>[]>();
  const providers = asRecord(localDevice.limits)?.providers;
  if (Array.isArray(providers)) {
    for (const raw of providers) {
      const account = asRecord(raw);
      const provider = safeId(account?.provider);
      if (!account || !provider) continue;
      const list = limitAccounts.get(provider) ?? [];
      list.push(account);
      limitAccounts.set(provider, list);
    }
  }

  // 活跃工具也只在上榜工具里挑，否则会指向屏幕上不存在的鱼
  const activeCandidates = new Map([...todayClients].filter(([id]) => isAllowed(id)));
  const activity = nextActiveTool(activityState, activeCandidates, nowMs);

  const tools: TokenMonitorTool[] = ranked.map(([id, _tokens], index) => {
    const limitId = CLIENT_TO_LIMIT[id] ?? id;
    const account = pickAccount(limitAccounts.get(limitId) ?? []);
    const fiveHour = quotaWindow(account, isFiveHourWindow);
    const sevenDay = quotaWindow(account, isSevenDayWindow);
    return {
      id,
      rank: index + 1,
      fiveHourPercent: fiveHour?.percent ?? null,
      sevenDayPercent: sevenDay?.percent ?? null,
      fiveHourResetsAt: fiveHour?.resetsAt ?? null,
      sevenDayResetsAt: sevenDay?.resetsAt ?? null,
      todayTokens: todayClients.get(id) ?? null,
      tokensPerMin: toolTokensPerMin(activity.state, id),
    };
  });

  const rate = today
    ? nextRate(rateState, today.tokens, nowMs)
    : { snapshot: { tokensPerMin: null, idle: true }, state: rateState };
  return {
    snapshot: {
      available: true,
      stale: updatedMs === 0 || nowMs - updatedMs > STALE_AFTER_MS,
      updatedAt: Math.floor((updatedMs || nowMs) / 1000),
      activeToolId: activity.activeToolId,
      tools,
      rate: rate.snapshot,
      today,
      last7,
      allTime,
    },
    rateState: rate.state,
    activityState: activity.state,
  };
}

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Token Monitor 0.109 起把 hub-devices.json 拆进 hub-devices.sqlite 的 hub_records 表：
 * 每行 (name, part, value)，name 与 part 都是 JSON 数组，拼起来是 value 在原 JSON 里的路径。
 * 浅层行是“外壳”（子对象留空），深层行再填进去，所以按路径由短到长写回即可还原原结构。
 */
export function rebuildHubRecords(
  rows: Iterable<{ name: unknown; part: unknown; value: unknown }>,
): unknown {
  const entries: { path: (string | number)[]; value: unknown }[] = [];
  for (const row of rows) {
    try {
      const name: unknown = JSON.parse(String(row.name));
      const part: unknown = JSON.parse(String(row.part));
      if (!Array.isArray(name) || !Array.isArray(part)) continue;
      const fullPath = [...name, ...part];
      if (!fullPath.every((key) => typeof key === "number" || (typeof key === "string" && !UNSAFE_KEYS.has(key)))) continue;
      entries.push({ path: fullPath as (string | number)[], value: JSON.parse(String(row.value)) });
    } catch {
      // 单行损坏不影响其余数据
    }
  }
  entries.sort((a, b) => a.path.length - b.path.length);

  let root: unknown = null;
  for (const { path: keys, value } of entries) {
    if (keys.length === 0) {
      root = value;
      continue;
    }
    if (root === null || typeof root !== "object") root = typeof keys[0] === "number" ? [] : {};
    let cursor = root as Record<string | number, unknown>;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const key = keys[i]!;
      let next = cursor[key];
      if (next === null || typeof next !== "object") {
        next = typeof keys[i + 1] === "number" ? [] : {};
        cursor[key] = next;
      }
      cursor = next as Record<string | number, unknown>;
    }
    cursor[keys[keys.length - 1]!] = value;
  }
  return root;
}

const HUB_SQLITE_QUERY =
  "SELECT name, part, value FROM hub_records WHERE name = '[]' OR name LIKE '[\"devices\",%'";

/** 文件不存在返回 undefined（交给旧版 JSON）；存在但读不出返回 null。只读打开，读完即关，不阻塞 Token Monitor 写入。 */
function readHubSqlite(filePath: string): unknown {
  if (!existsSync(filePath)) return undefined;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(filePath, { readOnly: true, timeout: 2000 });
    const rows = db.prepare(HUB_SQLITE_QUERY).all() as { name: unknown; part: unknown; value: unknown }[];
    return rebuildHubRecords(rows);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // 已关闭或未打开
    }
  }
}

export function createTokenMonitorReader(options: {
  dir?: string;
  now?: () => number;
  include?: readonly string[] | null;
} = {}) {
  const dir = options.dir ?? defaultTokenMonitorDir();
  const now = options.now ?? Date.now;
  let rateState: TokenMonitorRateState | null = null;
  let activityState: TokenMonitorActivityState | null = null;

  return {
    dir,
    poll(): TokenMonitorSnapshot {
      // 0.109 起是 SQLite；旧版 Token Monitor 仍是 JSON
      const fromSqlite = readHubSqlite(path.join(dir, "hub-devices.sqlite"));
      const hub = fromSqlite === undefined ? readJsonFile(path.join(dir, "hub-devices.json")) : fromSqlite;
      if (hub === null) {
        rateState = null;
        activityState = null;
        return EMPTY_TOKEN_MONITOR;
      }
      const settings = readJsonFile(path.join(dir, "settings.json"));
      const projected = projectTokenMonitor(hub, settings, now(), rateState, activityState, options.include ?? null);
      rateState = projected.rateState;
      activityState = projected.activityState;
      return projected.snapshot;
    },
  };
}
