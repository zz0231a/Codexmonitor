import type { BridgeEvent } from "./event-model.js";
import type { BridgeSnapshot, BridgeStatus, UsageWindow } from "./model.js";
import { normalizeCodexSnapshot, sanitizeTitle } from "./normalizer.js";
import type { StateStore } from "./state-store.js";

const HOOK_PRIORITY_MS = 10_000;
const MAX_ACTIVITIES = 5;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/**
 * 活跃状态的过期阈值：Codex 被强杀或终端被关闭时收不到 Stop / turn_aborted，
 * 会话会永远停在 working / needs_user。超过阈值没有任何新事件即降为 idle。
 * working 取 30 分钟，覆盖绝大多数长命令；needs_user 允许用户离开更久。
 */
const STALE_WORKING_MS = 30 * 60 * 1000;
const STALE_NEEDS_USER_MS = 2 * 60 * 60 * 1000;
const TERMINAL = new Set<BridgeStatus>(["done", "error", "idle"]);

const ACTIVITY_KIND: Record<string, string> = {
  UserPromptSubmit: "user_message",
  PreToolUse: "tool",
  PostToolUse: "tool",
  PermissionRequest: "approval",
  PreCompact: "reasoning",
  PostCompact: "reasoning",
  SubagentStart: "tool",
  SubagentStop: "tool",
  Stop: "completed",
  "event_msg:task_started": "reasoning",
  "event_msg:user_message": "user_message",
  "response_item:function_call": "tool",
  "response_item:custom_tool_call": "tool",
  "response_item:web_search_call": "tool",
  "event_msg:context_compacted": "reasoning",
  "event_msg:task_complete": "completed",
  "event_msg:turn_aborted": "completed",
  "event_msg:token_count": "token_count",
};

const ACTIVITY_TEXT: Record<string, string> = {
  UserPromptSubmit: "analyze input",
  PreToolUse: "run tool",
  PostToolUse: "run tool",
  PermissionRequest: "wait input",
  Stop: "task done",
  "event_msg:task_started": "working",
  "event_msg:user_message": "analyze input",
  "response_item:function_call": "run tool",
  "response_item:custom_tool_call": "run tool",
  "response_item:web_search_call": "web search",
  "event_msg:task_complete": "task done",
  "event_msg:turn_aborted": "aborted",
};

export interface SourceArbiterOptions {
  hookPriorityMs?: number;
  staleWorkingMs?: number;
  staleNeedsUserMs?: number;
  now?: () => number;
}

export interface SourceArbiter {
  accept(event: BridgeEvent): boolean;
  /** 定时调用：过期的活跃会话降为 idle、驱逐长期无活动的终态会话；有变化才刷新快照。 */
  refresh(): void;
}

interface SessionState {
  lastAcceptedAt: number;
  lastSeenAt: number; // 桥接本机最后一次收到该会话事件的墙钟时间；启动回放旧 JSONL 时不会被误判过期
  lastHookAt: number;
  status: BridgeStatus;
  project: string;
  model?: string;
  contextPercent?: number;
  usage: UsageWindow[];
  activities: { kind: string; text: string; at: number }[];
  at: number;
}

function isTerminal(status: BridgeStatus): boolean {
  return TERMINAL.has(status);
}

function mergeUsage(current: UsageWindow[], incoming?: UsageWindow[]): UsageWindow[] {
  if (!incoming || incoming.length === 0) return current;
  const byDuration = new Map(current.map((w) => [w.windowDurationMins, w]));
  for (const window of incoming) byDuration.set(window.windowDurationMins, window);
  return [...byDuration.values()].sort((a, b) => a.windowDurationMins - b.windowDurationMins);
}

export function createSourceArbiter(store: StateStore, options: SourceArbiterOptions = {}): SourceArbiter {
  const hookPriorityMs = options.hookPriorityMs ?? HOOK_PRIORITY_MS;
  const staleWorkingMs = options.staleWorkingMs ?? STALE_WORKING_MS;
  const staleNeedsUserMs = options.staleNeedsUserMs ?? STALE_NEEDS_USER_MS;
  const now = options.now ?? (() => Date.now());
  const sessions = new Map<string, SessionState>();

  // 降级按事件时间判定：最后一条记录已很旧的活跃会话不可能仍在运行，
  // 包括启动时回放的旧 JSONL。只改状态，不改 at / lastAcceptedAt，
  // 之后更新的事件仍可把它恢复为 working。
  function isStale(status: BridgeStatus, at: number, clock: number): boolean {
    const limit = status === "working" ? staleWorkingMs
      : status === "needs_user" ? staleNeedsUserMs
        : null;
    return limit !== null && clock - at > limit;
  }

  /** 返回是否有会话被降级或驱逐。 */
  function expire(clock: number): boolean {
    let changed = false;
    for (const [id, session] of sessions) {
      if (isStale(session.status, session.at, clock)) {
        session.status = "idle";
        session.activities = [...session.activities, { kind: "completed", text: "no recent activity", at: clock }]
          .slice(-MAX_ACTIVITIES);
        changed = true;
      }
      // 驱逐长时间无活动的会话，避免 sessions 表与快照体积无界增长。
      // 按桥接实际看到的墙钟时间判定，不按事件时间：启动时回放旧 JSONL
      // 的会话事件时间很旧，但它们是当前快照的全部来源，不能立即清掉。
      if (clock - session.lastSeenAt > SESSION_TTL_MS && isTerminal(session.status)) {
        sessions.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  function project(): void {
    const tasks = [...sessions.entries()].map(([id, session]) => {
      // 标题只用项目目录名，不取任何提示词内容。
      const title = sanitizeTitle(session.project) || "Codex Task";
      const task: Record<string, unknown> = {
        id,
        title,
        status: session.status,
        lastActiveAt: session.at,
        activities: session.activities,
      };
      if (session.model) task.model = session.model;
      if (session.contextPercent !== undefined) task.contextPercent = session.contextPercent;
      return task;
    });
    const usage = [...sessions.values()].flatMap((session) => session.usage);
    const snapshot: BridgeSnapshot = normalizeCodexSnapshot({
      tasks,
      rateLimits: usage.map((w) => ({
        usedPercent: 100 - w.remainingPercent,
        windowDurationMins: w.windowDurationMins,
        resetsAt: w.resetsAt,
      })),
    });
    store.update(snapshot);
  }

  return {
    refresh(): void {
      if (expire(now())) project();
    },
    accept(event: BridgeEvent): boolean {
      const clock = now();
      const current = sessions.get(event.sessionKey);
      if (event.source === "jsonl") {
        const sessionHookAt = current?.lastHookAt ?? 0;
        if (sessionHookAt > 0 && clock - sessionHookAt < hookPriorityMs) return false;
      }
      if (current && event.at < current.lastAcceptedAt) return false;
      if (current && isTerminal(current.status) && event.status === "working" && event.at <= current.at) return false;

      const kind = ACTIVITY_KIND[event.event] ?? "reasoning";
      const nextActivities = current ? [...current.activities] : [];
      if (kind !== "token_count") {
        nextActivities.push({
          kind,
          text: ACTIVITY_TEXT[event.event] ?? event.event,
          at: event.at,
        });
        while (nextActivities.length > MAX_ACTIVITIES) nextActivities.shift();
      }

      const next: SessionState = {
        lastAcceptedAt: event.at,
        lastSeenAt: clock,
        lastHookAt: event.source === "hook" ? clock : (current?.lastHookAt ?? 0),
        status: event.event === "event_msg:token_count" && current ? current.status : event.status,
        project: event.project || current?.project || "",
        model: event.model ?? current?.model,
        contextPercent: event.contextPercent ?? current?.contextPercent,
        usage: mergeUsage(current?.usage ?? [], event.usage),
        activities: nextActivities,
        at: event.at,
      };
      // 本身就已过期的活跃事件（如启动回放的旧记录）直接按 idle 收下，不追加过期提示，
      // 避免回放时活动列表被提示刷屏。
      if (isStale(next.status, next.at, clock)) next.status = "idle";
      sessions.set(event.sessionKey, next);
      store.updateSourceHealth(event.source, event.source === "hook"
        ? { connected: true, lastEventAt: event.at }
        : { available: true, lastRecordAt: event.at, fileFound: true });
      expire(clock);
      project();
      return true;
    },
  };
}
