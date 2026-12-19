// Qoder Cloud Agents HTTP/SSE 客户端与 SessionStore，自 src/qoder-client.js 机械迁入。
import { ERROR_CODES, ProviderError } from "../../core/errors.ts";
import { decodeSseData, createSseParser } from "../../sse.ts";
import type { CloudModelSpec } from "./config.ts";
import {
  extractQoderError,
  extractTextDelta,
  isQoderIdleEvent,
  isQoderRunningEvent,
  isRecord,
} from "./normalize.ts";

// streamEvents 产出的流事件：sse.ts 原始信封字段 + 解码后的 json（可为任意 JSON 值）。
interface CloudStreamEvent {
  id: string;
  event: string;
  data: string;
  json?: unknown;
}

// 私有 HTTP 选项：body 为任意 JSON 值（调用方已按 v0.1 形状构造）。
interface CloudRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export class CloudAgentsClient {
  baseUrl: string;
  accessToken: string;
  fetch: typeof globalThis.fetch;
  requestTimeoutMs: number;

  constructor({
    baseUrl,
    accessToken,
    fetchImpl = globalThis.fetch,
    requestTimeoutMs = 600000,
  }: {
    baseUrl?: string;
    accessToken?: string;
    fetchImpl?: typeof globalThis.fetch;
    requestTimeoutMs?: number;
  } = {}) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
    this.accessToken = accessToken || "";
    this.fetch = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  assertReady(): void {
    if (!this.baseUrl) throw new Error("QODER_API_BASE_URL is empty");
    if (!this.accessToken) throw new Error("QODER_ACCESS_TOKEN is empty");
    if (typeof this.fetch !== "function")
      throw new Error("fetch is not available in this Node runtime");
  }

  async createSession(
    modelSpec: CloudModelSpec,
    // title/metadata 为透传 JSON 字段（v0.1 原语义：真值链拼接，不校验类型）。
    {
      title,
      metadata,
      signal,
    }: { signal?: AbortSignal; title?: unknown; metadata?: Record<string, unknown> } = {},
  ): Promise<string | undefined> {
    this.assertReady();
    if (!modelSpec?.agentId)
      throw new Error(`model ${modelSpec?.modelId || ""} is missing agentId`);
    if (!modelSpec?.environmentId)
      throw new Error(`model ${modelSpec?.modelId || ""} is missing environmentId`);

    const agent: { id: string; type: string; version?: number } = {
      id: modelSpec.agentId,
      type: "agent",
    };
    if (
      modelSpec.agentVersion !== undefined &&
      modelSpec.agentVersion !== null &&
      modelSpec.agentVersion !== ""
    ) {
      agent.version = Number(modelSpec.agentVersion);
      if (!Number.isSafeInteger(agent.version) || agent.version <= 0)
        throw new Error("Invalid Qoder agent version");
    }

    const body = {
      agent,
      environment_id: modelSpec.environmentId,
      title: title || modelSpec.title || `Qoder proxy: ${modelSpec.modelId}`,
      metadata: {
        via: "qoder-proxy-api",
        model: modelSpec.modelId,
        ...modelSpec.metadata,
        ...metadata,
      },
    };

    const json = await this.requestJson("/sessions", { method: "POST", body, signal });
    // v0.1 信封兼容：{id} / {data:{id}} / {session:{id}} 取首个真值（实践为 string）。
    const direct = json?.id;
    const nested = isRecord(json?.data) ? json.data.id : undefined;
    const session = isRecord(json?.session) ? json.session.id : undefined;
    return (direct || nested || session) as string | undefined;
  }

  async sendUserMessage(
    sessionId: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    this.assertReady();
    const content = [{ type: "text", text: text || " " }];
    return this.requestJson(`/sessions/${encodeURIComponent(sessionId)}/events`, {
      method: "POST",
      signal,
      body: { events: [{ type: "user.message", content }] },
    });
  }

  async archiveSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    try {
      await this.requestJson(`/sessions/${encodeURIComponent(sessionId)}/archive`, {
        method: "POST",
      });
    } catch {
      // Archival is best-effort for ephemeral compatibility calls.
    }
  }

  async latestEventId(sessionId: string, signal?: AbortSignal): Promise<string> {
    const { data } = await this.requestJson(
      `/sessions/${encodeURIComponent(sessionId)}/events?limit=1&order=desc`,
      { signal },
    );
    if (!Array.isArray(data)) throw new Error("Invalid Qoder history");
    if (typeof data[0]?.id !== "string" || !data[0].id.trim())
      throw new Error("Missing latest Qoder event id");
    return data[0].id;
  }

  async runTurn({
    sessionId,
    prompt,
    onDelta,
    isNewSession = false,
    signal,
  }: {
    sessionId: string;
    prompt: string;
    isNewSession?: boolean;
    onDelta?: (delta: string, event: CloudStreamEvent) => void;
    signal?: AbortSignal;
  }): Promise<string> {
    let output = "";
    for await (const { delta, event } of this.turnDeltas(sessionId, prompt, signal, isNewSession)) {
      output += delta;
      onDelta?.(delta, event);
    }
    return output;
  }

  async *turnDeltas(
    sessionId: string,
    prompt: string,
    signal?: AbortSignal,
    fresh = false,
    onSent?: () => void,
  ) {
    const previous = fresh ? "" : await this.latestEventId(sessionId, signal);
    const sent = await this.sendUserMessage(sessionId, prompt, signal);
    onSent?.();
    const cursor =
      Array.isArray(sent.data) && typeof sent.data[0]?.id === "string" && sent.data[0].id.trim()
        ? sent.data[0].id
        : previous;
    const state = {};
    let started = !!cursor;
    for await (const event of this.streamEvents(sessionId, signal, cursor)) {
      if (event.data === "[DONE]") return;
      const error = extractQoderError(event);
      if (error)
        throw new ProviderError(
          ERROR_CODES.PROVIDER_PROTOCOL_ERROR,
          error.includes(this.accessToken) ? "Qoder error" : error,
        );
      if (isQoderRunningEvent(event)) {
        started = true;
        continue;
      }
      const delta = extractTextDelta(event, state);
      if (delta) {
        started = true;
        yield { delta, event };
      }
      if (started && isQoderIdleEvent(event)) return;
    }
  }

  async *streamEvents(
    sessionId: string,
    signal: AbortSignal | undefined,
    lastEventId = "",
  ): AsyncGenerator<CloudStreamEvent> {
    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (lastEventId) headers["last-event-id"] = lastEventId;
    const response = await this.request(
      `/sessions/${encodeURIComponent(sessionId)}/events/stream?event_deltas[]=agent.message`,
      {
        method: "GET",
        headers,
        signal,
      },
    );

    const decoder = new TextDecoder();
    const parser = createSseParser();
    if (!response.body) {
      throw new ProviderError(
        ERROR_CODES.PROVIDER_PROTOCOL_ERROR,
        "Qoder event stream returned an empty body",
      );
    }
    for await (const chunk of response.body) {
      for (const raw of parser.push(decoder.decode(chunk, { stream: true })))
        yield { ...raw, json: decodeSseData(raw.data) };
    }
    for (const raw of parser.push(decoder.decode()).concat(parser.flush()))
      yield { ...raw, json: decodeSseData(raw.data) };
  }

  async requestJson(
    path: string,
    { method = "GET", body, headers = {}, signal }: CloudRequestOptions = {},
  ): Promise<Record<string, unknown>> {
    const response = await this.request(path, { method, body, headers, signal });
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Qoder returned non-JSON response");
    }
  }

  async request(
    path: string,
    { method = "GET", body, headers = {}, signal }: CloudRequestOptions = {},
  ): Promise<Response> {
    this.assertReady();
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const url = `${this.baseUrl}${path}`;
    const requestHeaders: Record<string, string> = {
      authorization: `Bearer ${this.accessToken}`,
      ...headers,
    };
    const init: RequestInit = {
      method,
      headers: requestHeaders,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    };
    if (body !== undefined) {
      requestHeaders["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await this.fetch(url, init);
    } catch (error) {
      // 超时 abort 与客户端 abort 分流：前者是 PROVIDER_TIMEOUT，不是不可用。
      if (timeout.aborted && !signal?.aborted) {
        throw new ProviderError(
          ERROR_CODES.PROVIDER_TIMEOUT,
          `Qoder request timeout after ${this.requestTimeoutMs}ms`,
          { cause: error },
        );
      }
      throw error;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new ProviderError(ERROR_CODES.PROVIDER_UNAVAILABLE, `Qoder HTTP ${response.status}`, {
        status: response.status,
      });
    }
    return response;
  }
}

interface StoredSession {
  sessionId: string;
  updatedAt: number;
}

export class SessionStore {
  ttlMs: number;
  maxEntries: number;
  sessions: Map<string, StoredSession>;

  constructor({ ttlMs = 2 * 60 * 60 * 1000, maxEntries = 1000 } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.sessions = new Map();
  }

  get(key: string): string | null {
    if (!key) return null;
    const entry = this.sessions.get(key);
    if (!entry) return null;
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      this.sessions.delete(key);
      return null;
    }
    this.sessions.delete(key);
    entry.updatedAt = Date.now();
    this.sessions.set(key, entry);
    return entry.sessionId;
  }

  set(key: string, sessionId: string): void {
    if (!key || !sessionId || this.maxEntries <= 0) return;
    const now = Date.now();
    this.sessions.delete(key);
    for (const [k, v] of this.sessions) {
      if (now - v.updatedAt <= this.ttlMs && this.sessions.size < this.maxEntries) break;
      this.sessions.delete(k);
    }
    this.sessions.set(key, { sessionId, updatedAt: now });
  }

  delete(key: string): void {
    this.sessions.delete(key);
  }
}
