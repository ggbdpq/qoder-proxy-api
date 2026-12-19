// Qoder Cloud SSE 事件 → Canonical Event 的归一化层。
import type { CanonicalRequest } from "../../core/request.ts";

// 宽松 JSON 记录：动态取值的统一读取形状（值保持 unknown，消费处自行窄化）。
export type JsonRecord = { [key: string]: unknown };

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}

// Cloud SSE 事件信封：sse.ts 解析出的原始字段 + 已解码 json（二者可能只存在其一）。
interface QoderSseEvent {
  id?: string;
  event?: string;
  data?: unknown;
  json?: unknown;
}

// null 表示该 ID 已经收到终态，不再保留消息正文。
interface TextDeltaState {
  emitted?: string;
  messages?: Map<string, string | null>;
  fullTextsSeen?: Set<string>;
}

const DIRECT_DELTA_PATHS: string[][] = [
  ["delta", "content", "text"],
  ["delta", "text"],
  ["delta", "content"],
  ["delta", "output_text"],
  ["event", "delta", "text"],
  ["event", "delta", "content"],
  ["message", "delta", "text"],
  ["message", "delta", "content"],
  ["text_delta"],
  ["partial_text"],
  ["content_delta", "text"],
  ["output_text_delta"],
];

const FULL_TEXT_PATHS: string[][] = [
  ["text"],
  ["content", "text"],
  ["message", "text"],
  ["message", "content", "text"],
  ["event", "text"],
  ["event", "content", "text"],
];

// 同一类内部事件也可能被包在 event_delta 或 content 数组中。
function nonAnswer(type: unknown): boolean {
  return (
    typeof type === "string" &&
    /^(user\.|session\.|(?:agent\.)?(?:thinking|reasoning|tool_use|tool_result|error|diagnostic)(?:[._]|$))/i.test(
      type,
    )
  );
}

export function extractTextDelta(sseEvent: QoderSseEvent, state: TextDeltaState = {}): string {
  const eventName = String(getPath(sseEvent.json, ["type"]) || sseEvent.event || "").toLowerCase();
  const data = sseEvent?.json ?? sseEvent?.data;
  if (data == null || data === "[DONE]") return "";

  if (nonAnswer(eventName) || nonAnswer(sseEvent.event)) return "";
  // 快照中的消息 ID 与增量的 event_id 对齐，外层 SSE 游标可能每帧都变。
  const id = String(
    getPath(data, ["event_id"]) ||
      getPath(data, ["message", "id"]) ||
      getPath(data, ["id"]) ||
      sseEvent.id ||
      "",
  );
  const prev = id ? state.messages?.get(id) : state.emitted;
  if (prev === null) return "";
  function emit(text: string) {
    const output = (prev ?? "") + text;
    if (id) (state.messages ??= new Map()).set(id, output);
    else state.emitted = output;
    return text;
  }
  if (typeof data === "string") {
    if (looksLikeStatus(eventName) || looksLikeControl(data)) return "";
    return eventName.includes("delta") || eventName.includes("message") ? emit(data) : "";
  }

  // data 为已解码 JSON（对象/数组）；按宽松记录读取，保持 v0.1 动态取值语义。
  const payload = data as JsonRecord;

  for (const path of DIRECT_DELTA_PATHS) {
    const value = getPath(payload, path, true);
    if (typeof value === "string" && value) return emit(value);
  }

  const contentDelta = extractFromContentArray(
    getPath(payload, ["delta", "content"], true) ||
      getPath(payload, ["event", "delta", "content"], true) ||
      getPath(payload, ["message", "delta", "content"], true),
  );
  if (contentDelta) return emit(contentDelta);

  if (eventName.includes("delta")) {
    const anyDelta = findStringByKey(payload, ["text", "content", "output_text", "delta"]);
    if (anyDelta) return emit(anyDelta);
  }

  if (
    eventName.includes("agent.message") ||
    eventName.includes("assistant.message") ||
    payload.type === "agent.message"
  ) {
    const full = extractFullText(payload);
    if (!full) return "";
    if (id) (state.messages ??= new Map()).set(id, null);
    else {
      if (state.fullTextsSeen?.has(full)) return "";
      (state.fullTextsSeen ||= new Set()).add(full);
      state.emitted = full;
    }
    return prev && full.startsWith(prev) ? full.slice(prev.length) : full;
  }

  return "";
}

export function isQoderIdleEvent(sseEvent: QoderSseEvent): boolean {
  const eventName = String(sseEvent?.event || "").toLowerCase();
  const type = String(getPath(sseEvent?.json, ["type"]) || "").toLowerCase();
  if (type.startsWith("session.thread_") || eventName.startsWith("session.thread_")) return false;
  const status = String(getPath(sseEvent?.json, ["status"]) || "").toLowerCase();
  return eventName === "session.status_idle" || type === "session.status_idle" || status === "idle";
}

export function isQoderRunningEvent(sseEvent: QoderSseEvent): boolean {
  const eventName = String(sseEvent?.event || "").toLowerCase();
  const type = String(getPath(sseEvent?.json, ["type"]) || "").toLowerCase();
  if (type.startsWith("session.thread_") || eventName.startsWith("session.thread_")) return false;
  const status = String(getPath(sseEvent?.json, ["status"]) || "").toLowerCase();
  return (
    eventName === "session.status_running" ||
    type === "session.status_running" ||
    status === "running" ||
    status === "rescheduling"
  );
}

export function extractQoderError(sseEvent: QoderSseEvent): string | null {
  const eventName = String(sseEvent?.event || "").toLowerCase();
  const data = sseEvent?.json ?? sseEvent?.data;
  const type = String(getPath(data, ["type"]) || "").toLowerCase();
  if ([eventName, type].some((t) => t === "session.deleted" || t === "session.status_terminated"))
    return "Qoder session terminated";
  if (![eventName, type].some((t) => t === "error" || t === "session.error")) return null;
  if (getPath(data, ["error", "retry_status", "type"]) === "retrying") return null;
  // v0.1 显式 message 仍可见，不能把整个错误信封或原始诊断当作消息。
  const message = getPath(data, ["error", "message"]) || getPath(data, ["message"]);
  return typeof message === "string" && message ? message : "Qoder error";
}

// CanonicalRequest → Cloud prompt 文本。保持 v0.1 "Role: text" 扁平化语义。
export function canonicalToPrompt(request: CanonicalRequest): string {
  const parts = [];
  const systemText = flattenContent(request.system);
  if (systemText) parts.push(`System: ${systemText}`);
  for (const message of request.messages ?? []) {
    if (!message || typeof message !== "object") continue;
    const text = flattenContent(message.content);
    if (!text) continue;
    parts.push(`${normalizeRole(message.role)}: ${text}`);
  }
  return parts.join("\n\n");
}

function flattenContent(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: unknown[] = content;
    return parts
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isRecord(part)) return "";
        if (typeof part.text === "string") return part.text;
        if (part.type === "image") return "[image: attached]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function normalizeRole(role: unknown): string {
  const raw = String(role || "user").toLowerCase();
  if (raw === "developer") return "Developer";
  if (raw === "system") return "System";
  if (raw === "assistant") return "Assistant";
  if (raw === "tool") return "Tool";
  return "User";
}

function extractFullText(data: unknown): string {
  for (const path of FULL_TEXT_PATHS) {
    const value = getPath(data, path, true);
    if (typeof value === "string" && value) return value;
  }
  return (
    extractFromContentArray(
      getPath(data, ["content"]) ||
        getPath(data, ["message", "content"], true) ||
        getPath(data, ["event", "content"], true),
    ) || ""
  );
}

function extractFromContentArray(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const parts: unknown[] = value;
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isRecord(part) || nonAnswer(part.type)) return "";
      const text = part.text || part.output_text || part.content;
      return typeof text === "string" ? text : "";
    })
    .filter(Boolean)
    .join("");
}

// 宽松逐级取值：任一层不是对象即返回 undefined（与连续可选链语义一致）。
function getPath(obj: unknown, path: readonly string[], answerOnly = false): unknown {
  let current: unknown = obj;
  for (const key of path) {
    if (!isRecord(current) || (answerOnly && nonAnswer(current.type))) return undefined;
    current = current[key];
  }
  return current;
}

function findStringByKey(value: unknown, keys: string[]): string {
  const stack = [value];
  while (stack.length) {
    const item = stack.pop();
    if (!isRecord(item) || nonAnswer(item.type)) continue;
    for (const key of keys) {
      const candidate = item[key];
      if (typeof candidate === "string" && candidate) return candidate;
    }
    const children = Object.keys(item);
    for (let i = children.length - 1; i >= 0; i--) {
      const key = children[i];
      if (!/^(metadata|error|diagnostics?|debug|arguments|input)$/i.test(key))
        stack.push(item[key]);
    }
  }
  return "";
}

function looksLikeStatus(value: string): boolean {
  return value.includes("status") || value.includes("heartbeat");
}

function looksLikeControl(value: string): boolean {
  return ["idle", "running", "rescheduling", "terminated"].includes(String(value).toLowerCase());
}
