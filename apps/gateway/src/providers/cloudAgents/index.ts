// CloudAgentsProvider：Qoder Cloud Agents 的出站适配器。
// 上游 SSE 在本 Provider 内归一为 Canonical Event；协议层不感知 Cloud 私有语义。
import { ERROR_CODES, ProviderError } from "../../core/errors.ts";
import { assertCapability } from "../../core/capabilities.ts";
import type { ProviderCapabilities } from "../../core/capabilities.ts";
import type { CanonicalRequest, ProviderContext } from "../../core/request.ts";
import type { ProviderEvent } from "../../core/events.ts";
import type { ProviderModel } from "../../core/provider.ts";
import type { CloudAgentsClient, SessionStore } from "./client.ts";
import type { CloudModelSpec } from "./config.ts";
import { canonicalToPrompt } from "./normalize.ts";

export class CloudAgentsProvider {
  id = "cloudAgents";
  kind = "qoder-cloudAgents" as const;
  label = "Qoder Cloud Agents";

  private turns = new Map<string, Promise<void>>();
  client: CloudAgentsClient;
  sessions: SessionStore;
  modelMap: Record<string, CloudModelSpec>;
  archiveEphemeralSessions: boolean;

  constructor({
    client,
    sessionStore,
    modelMap,
    archiveEphemeralSessions = true,
  }: {
    client?: CloudAgentsClient;
    sessionStore?: SessionStore;
    modelMap?: Record<string, CloudModelSpec>;
    archiveEphemeralSessions?: boolean;
  } = {}) {
    // client/sessionStore 缺省即不可用（v0.1 不做兜底）。
    this.client = client!;
    this.sessions = sessionStore!;
    this.modelMap = modelMap || {};
    this.archiveEphemeralSessions = archiveEphemeralSessions;
  }

  capabilities(): ProviderCapabilities {
    return {
      streaming: true,
      cancellation: true,
      sessions: "native",
      tools: "none",
      thinking: "none",
      vision: "none",
      modelDiscovery: "configured",
      usage: "none",
      resume: "none",
    };
  }

  async listModels(): Promise<ProviderModel[]> {
    return Object.values(this.modelMap).map((spec) => ({ id: spec.modelId, label: spec.title }));
  }

  async *stream(
    request: CanonicalRequest,
    context: ProviderContext,
  ): AsyncGenerator<ProviderEvent> {
    const alias =
      !request.model || request.model === "default" ? Object.keys(this.modelMap)[0] : request.model;
    const spec = this.modelMap[alias!];
    if (!spec || !Object.hasOwn(this.modelMap, alias!)) {
      throw new ProviderError(ERROR_CODES.MODEL_NOT_FOUND, `unknown model: ${alias}`);
    }
    assertCapability(this.capabilities(), request);

    const prompt = canonicalToPrompt(request);
    const sessionKey = context.conversationId || "";
    const key = sessionKey && JSON.stringify([spec.modelId, sessionKey]);
    // 同一会话的轮次共用事件流，必须等前一轮迭代结束再发消息。
    const previous = this.turns.get(key);
    const turn = Promise.withResolvers<void>();
    if (key) this.turns.set(key, turn.promise);
    try {
      if (previous) await previous;
      context.signal?.throwIfAborted();
      const cached = this.sessions.get(key);
      const sessionId =
        cached || (await this.createSessionGuarded(spec, request, sessionKey, context.signal));
      if (key && !cached) this.sessions.set(key, sessionId);
      try {
        yield { type: "message.start" };
        yield* this.consumeTurn(sessionId, prompt, context.signal, !cached);
      } finally {
        if (!key && this.archiveEphemeralSessions) await this.client.archiveSession(sessionId);
      }
    } finally {
      turn.resolve();
      if (this.turns.get(key) === turn.promise) this.turns.delete(key);
    }
  }

  async createSessionGuarded(
    spec: CloudModelSpec,
    request: CanonicalRequest,
    sessionKey: string,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      const sessionId = await this.client.createSession(spec, {
        signal,
        title: request.metadata?.title,
        metadata: { downstream: "compatible-api", session_key: sessionKey || undefined },
      });
      if (typeof sessionId !== "string" || !sessionId.trim()) {
        throw new ProviderError(
          ERROR_CODES.PROVIDER_PROTOCOL_ERROR,
          "Qoder did not return a session id",
        );
      }
      return sessionId;
    } catch (error) {
      throw toProviderError(error, signal);
    }
  }

  async *consumeTurn(
    sessionId: string,
    prompt: string,
    signal?: AbortSignal,
    fresh = false,
  ): AsyncGenerator<ProviderEvent> {
    try {
      for await (const { delta } of this.client.turnDeltas(sessionId, prompt, signal, fresh)) {
        yield { type: "text.delta", text: delta };
      }
      yield { type: "message.end", stopReason: "stop" };
    } catch (error) {
      yield { type: "error", error: toProviderError(error, signal) };
    }
  }
}

function toProviderError(error: unknown, signal: AbortSignal | undefined): ProviderError {
  if (error instanceof ProviderError) return error;
  if (errorField(error, "name") === "TimeoutError")
    return new ProviderError(ERROR_CODES.PROVIDER_TIMEOUT, "Qoder request timeout");
  if (signal?.aborted || errorField(error, "name") === "AbortError") {
    return new ProviderError(
      ERROR_CODES.PROVIDER_ABORTED,
      "request aborted before upstream finished",
    );
  }
  return new ProviderError(ERROR_CODES.PROVIDER_UNAVAILABLE, errorText(error), {
    cause: error,
  });
}

// 等价于原 `error?.message || String(error)`（v0.1 动态取值；message 字段实践为 string）。
function errorText(error: unknown): string {
  return (errorField(error, "message") || String(error)) as string;
}

// 宽松 JSON 记录：动态取值的统一读取形状（值保持 unknown，消费处自行窄化）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// unknown error 的诊断字段读取：非对象时与原可选链一样得到 undefined。
function errorField(error: unknown, field: string): unknown {
  return isRecord(error) ? error[field] : undefined;
}
