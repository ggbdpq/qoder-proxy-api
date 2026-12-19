// CloudAgentsProvider：Qoder Cloud Agents 的出站适配器。
// 上游 SSE 在本 Provider 内归一为 Canonical Event；协议层不感知 Cloud 私有语义。
import { ERROR_CODES, ProviderError, toProviderError } from "../../core/errors.ts";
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
    if (key) {
      // 排队者可以先取消，但它的后继仍需等待前一轮结束。
      const tail = previous ? previous.then(() => turn.promise) : turn.promise;
      this.turns.set(key, tail);
      void tail.then(() => {
        if (this.turns.get(key) === tail) this.turns.delete(key);
      });
    }
    try {
      if (previous && !context.signal.aborted) {
        const cancel = () => turn.resolve();
        context.signal.addEventListener("abort", cancel, { once: true });
        try {
          await Promise.race([previous, turn.promise]);
        } finally {
          context.signal.removeEventListener("abort", cancel);
        }
      }
      if (context.signal?.aborted) throw toProviderError(context.signal.reason, context.signal);
      const cached = this.sessions.get(key);
      const sessionId =
        cached || (await this.createSessionGuarded(spec, request, sessionKey, context.signal));
      // 空会话没有可供下轮续接的游标，首条消息被接受后才能复用。
      let reusable = !!cached;
      try {
        yield { type: "message.start" };
        yield* this.consumeTurn(sessionId, prompt, context.signal, !cached, () => {
          if (key && !cached) {
            this.sessions.set(key, sessionId);
            reusable = true;
          }
        });
      } finally {
        if (!reusable && this.archiveEphemeralSessions) await this.client.archiveSession(sessionId);
      }
    } finally {
      turn.resolve();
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
    onSent?: () => void,
  ): AsyncGenerator<ProviderEvent> {
    try {
      for await (const { delta } of this.client.turnDeltas(
        sessionId,
        prompt,
        signal,
        fresh,
        onSent,
      )) {
        yield { type: "text.delta", text: delta };
      }
      yield { type: "message.end", stopReason: "stop" };
    } catch (error) {
      yield { type: "error", error: toProviderError(error, signal) };
    }
  }
}
