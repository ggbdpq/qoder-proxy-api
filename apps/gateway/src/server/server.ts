// 进站路由与胶水层：只做协议分发、会话 key 提取、错误映射。
// 不出现任何 Qoder 上游协议细节；模型解析的默认别名规则保留 v0.1 语义。
import http from "node:http";
import type { IncomingMessage } from "node:http";
import { aggregateStream } from "../core/aggregate.ts";
import { ERROR_CODES, ProviderError, toProviderError } from "../core/errors.ts";
import type { ProviderEvent } from "../core/events.ts";
import { createProviderContext } from "../core/request.ts";
import type { CanonicalRequest } from "../core/request.ts";
import type { QoderProvider } from "../core/provider.ts";
import { CloudAgentsClient, SessionStore } from "../providers/cloudAgents/client.ts";
import { CloudAgentsProvider } from "../providers/cloudAgents/index.ts";
import { createProviderRegistry } from "../routing/providerRegistry.ts";
import type { ProviderRegistry } from "../routing/providerRegistry.ts";
import { parseModelRoutes, resolveModel } from "../routing/modelRouter.ts";
import type { ModelRoutes } from "../routing/modelRouter.ts";
import { handleChatCompletions } from "../protocols/openai/chat.ts";
import { handleResponses } from "../protocols/openai/responses.ts";
import { handleAnthropicMessages } from "../protocols/anthropic/messages.ts";
import { loadConfig, publicConfig } from "../config.ts";
import type { AppConfig } from "../config.ts";
import {
  HttpError,
  parseUrl,
  readJsonBody,
  requireBearer,
  setCors,
  wireId,
  writeJson,
  writeOpenAIError,
} from "./http.ts";
import type { IncomingBody, ProtocolHandlerArgs, ProtocolRun } from "./http.ts";
import type { RouteEventBus } from "../routing/routeEvents.ts";
import { traceRequest, type Trace } from "./trace.ts";

export interface ServerDeps {
  events?: RouteEventBus;
  lifecycle?: { active: number; draining: boolean };
  qoderClient?: CloudAgentsClient;
  sessionStore?: SessionStore;
  cloudAgentsProvider?: CloudAgentsProvider;
  providerRegistry?: ProviderRegistry;
  modelRoutes?: ModelRoutes;
  defaultProviderId?: string;
}

export function createServer(config: AppConfig = loadConfig(), deps: ServerDeps = {}) {
  const client =
    deps.qoderClient ||
    new CloudAgentsClient({
      baseUrl: config.qoderApiBaseUrl,
      accessToken: config.qoderAccessToken,
      requestTimeoutMs: config.requestTimeoutMs,
    });
  const sessions = deps.sessionStore || new SessionStore({ ttlMs: config.sessionTtlMs });
  const cloudAgents =
    deps.cloudAgentsProvider ||
    new CloudAgentsProvider({
      client,
      sessionStore: sessions,
      modelMap: config.modelMap,
      archiveEphemeralSessions: config.archiveEphemeralSessions,
    });

  const registry = deps.providerRegistry || createProviderRegistry();
  if (!deps.providerRegistry) registry.register(cloudAgents);
  const modelRoutes =
    deps.modelRoutes ??
    parseModelRoutes({
      modelMap: config.modelMap,
      routesJson: config.modelRoutes,
    });
  // 显式路由未命中的模型名直通默认 provider（路由策略，非故障 fallback）。
  const defaultProviderId = deps.defaultProviderId || registry.ids()[0];
  const listIssues = new Map<string, string>();

  return http.createServer(async (req, res) => {
    setCors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // 客户端提前断开时中止上游，避免子连接与流继续消耗。
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    let trace: Trace | undefined;
    let failure: string | undefined;
    const gate = deps.lifecycle;
    if (gate?.draining) return writeOpenAIError(res, 503, "draining", "server_error");
    if (gate) gate.active++;
    try {
      const url = parseUrl(req);
      if (req.method === "GET" && url.pathname === "/health") {
        writeJson(res, 200, { ok: true, config: publicConfig(config) });
        return;
      }

      if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
        requireBearer(req, config.proxyApiKey);
        writeJson(res, 200, await collectModels(registry, listIssues));
        return;
      }

      const route = resolveRoute(req.method, url.pathname);
      if (route) {
        if (deps.events) trace = traceRequest(deps.events, route.path);
        requireBearer(req, config.proxyApiKey);
        const body = await readJsonBody(req);
        // model 解析：显式路由优先，否则直通默认 provider 裁决。
        // 空/缺省 model 统一以 "default" 传递，由目标 Provider 决定默认模型。
        const requested = String(body.model || "").trim() || "default";
        const explicit = modelRoutes.has(requested);
        trace?.begin(explicit ? requested : "…", body.stream === true);
        const resolved = await resolveModel(registry, modelRoutes, requested, {
          defaultProviderId,
        });
        trace?.decide(resolved.route, explicit);
        const run = createRunner(
          resolved.provider,
          {
            conversationId: getSessionKey(req, body),
            signal: controller.signal,
          },
          trace,
        );
        // 显式路由命中时用路由后的目标 model；直通时 resolved.route.model 即原别名。
        await route.handle({ req, res, body, model: resolved.route.model, run });
        return;
      }

      writeOpenAIError(
        res,
        404,
        `route not found: ${req.method} ${url.pathname}`,
        "not_found_error",
      );
    } catch (error) {
      const mapped = mapError(error);
      failure =
        error instanceof ProviderError && Object.hasOwn(ERROR_CODES, error.code)
          ? error.code
          : "HTTP_" + mapped.status;
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        // 流已开始：结构化错误已无法送达，截断连接让客户端看到不完整流。
        res.end();
        return;
      }
      const message =
        error instanceof HttpError || error instanceof ProviderError ? error.message : "";
      writeOpenAIError(
        res,
        mapped.status,
        message || "internal server error",
        mapped.type,
        error instanceof HttpError
          ? error.details
          : error instanceof ProviderError && error.code === ERROR_CODES.MODEL_NOT_FOUND
            ? { hint: "Check the alias in QODER_MODEL_ROUTES and the target model in /v1/models." }
            : undefined,
      );
    } finally {
      if ((trace || gate) && !res.writableFinished && !res.destroyed) {
        await new Promise<void>((resolve) => res.once("close", resolve));
      }
      trace?.end(
        controller.signal.aborted || !res.writableFinished,
        failure,
        res.headersSent ? res.statusCode : undefined,
      );
      if (gate) gate.active--;
    }
  });
}

interface RouteEntry {
  method: string;
  path: string;
  handle: (args: ProtocolHandlerArgs) => Promise<void>;
}

const ROUTES: RouteEntry[] = [
  { method: "POST", path: "/v1/chat/completions", handle: handleChatCompletions },
  { method: "POST", path: "/v1/responses", handle: handleResponses },
  { method: "POST", path: "/v1/messages", handle: handleAnthropicMessages },
];

// /v1/models 来自统一 Model Registry：聚合全部 provider 的 listModels。
// owned_by 固定品牌名，不暴露 provider 拓扑。
async function collectModels(registry: ProviderRegistry, issues: Map<string, string>) {
  const created = Math.floor(Date.now() / 1000);
  const data: Array<{ id: string; object: string; created: number; owned_by: string }> = [];
  const lists = await Promise.all(
    registry.ids().map(async (id) => {
      let models;
      try {
        models = await registry.get(id)!.listModels();
      } catch {
        // 保留其他目录，诊断不含上游错误原文。
      }
      const issue = !models ? "failed" : !models.length ? "empty" : undefined;
      if (issues.get(id) !== issue) {
        console.warn(`[models] ${id} listModels ${issue ?? "recovered"}`);
        if (issue) issues.set(id, issue);
        else issues.delete(id);
      }
      return models ?? [];
    }),
  );
  for (const models of lists) {
    for (const model of models) {
      data.push({ id: model.id, object: "model", created, owned_by: "qoder-proxy-api" });
    }
  }
  return { object: "list", data };
}

function resolveRoute(method: string | undefined, pathname: string): RouteEntry | undefined {
  return ROUTES.find((route) => route.method === method && route.path === pathname);
}

// 协议适配器拿到的唯一出站接口：聚合（非流式）或事件流（流式）。
function createRunner(
  provider: QoderProvider,
  { conversationId, signal }: { conversationId?: string; signal: AbortSignal },
  trace?: Trace,
): ProtocolRun {
  const context = createProviderContext({
    requestId: trace?.requestId ?? wireId("req"),
    onFirstByte: trace?.onFirstByte,
    conversationId: conversationId || undefined,
    signal,
  });
  // 第一帧之前保留 HTTP 错误映射。之后将异常和意外 EOF 统一交给协议错误帧。
  async function* stream(request: CanonicalRequest): AsyncGenerator<ProviderEvent> {
    let started = false;
    let missing = false;
    try {
      trace?.attempt();
      for await (const event of provider.stream(request, context)) {
        if (event.type === "error") throw event.error;
        trace?.event(event);
        started = true;
        yield event;
        if (event.type === "message.end") return;
      }
      missing = true;
      throw new ProviderError(
        ERROR_CODES.PROVIDER_PROTOCOL_ERROR,
        "upstream ended without message.end",
      );
    } catch (error) {
      const cause = toProviderError(error, signal);
      if (!signal.aborted) trace?.fail(cause, missing);
      const failure = clientError(cause, request);
      if (!started) throw failure;
      yield { type: "error", error: failure };
    }
  }
  return {
    aggregate(request) {
      return aggregateStream(stream(request));
    },
    stream,
  };
}

// 网络异常、命令行 stderr 及解析器报错可能包含原始输入，不能照搬到 wire。
function clientError(error: ProviderError, request: CanonicalRequest) {
  switch (error.code) {
    case ERROR_CODES.PROVIDER_UNAVAILABLE:
      return new ProviderError(
        error.code,
        error.status
          ? `Qoder HTTP ${error.status}`
          : "Provider unavailable. Check the selected provider's configuration and connection.",
      );
    case ERROR_CODES.PROVIDER_AUTH_ERROR:
      return new ProviderError(
        error.code,
        "Provider authentication failed. Check the selected provider's credentials.",
      );
    case ERROR_CODES.PROVIDER_PROTOCOL_ERROR: {
      const echoes = (value?: string) => !!value && error.message.includes(value);
      const echoesContent = (content: CanonicalRequest["system"]) => {
        if (!Array.isArray(content)) return echoes(content);
        return content.some((part) => {
          switch (part.type) {
            case "text":
              return echoes(part.text);
            case "thinking":
              return echoes(part.text) || echoes(part.signature);
            case "image":
              return echoes(part.url) || echoes(part.data);
            case "tool_call":
              return echoes(part.arguments);
            case "tool_result":
              return echoes(part.content);
          }
        });
      };
      if (echoesContent(request.system) || request.messages.some((m) => echoesContent(m.content))) {
        return new ProviderError(error.code, "Upstream protocol error");
      }
    }
  }
  return error;
}

// ProviderError → 下游 HTTP 语义。上游失败保持 500（v0.1 行为）；
// 模型与能力问题属于请求方错误，映射 400。
function mapError(error: unknown): { status: number; type: string } {
  if (error instanceof HttpError) {
    return {
      status: error.status,
      type: error.status >= 500 ? "server_error" : "invalid_request_error",
    };
  }
  if (
    error instanceof ProviderError &&
    (error.code === ERROR_CODES.MODEL_NOT_FOUND ||
      error.code === ERROR_CODES.UNSUPPORTED_CAPABILITY)
  ) {
    return { status: 400, type: "invalid_request_error" };
  }
  return { status: 500, type: "server_error" };
}

function getSessionKey(req: IncomingMessage, body: IncomingBody): string {
  const conversation = body.conversation;
  const key =
    req.headers["x-qoder-session-id"] ||
    body.metadata?.qoder_session_id ||
    body.metadata?.session_id ||
    (conversation && typeof conversation === "object" && "id" in conversation
      ? conversation.id
      : conversation) ||
    body.conversation_id ||
    body.user ||
    "";
  if (typeof key !== "string" && typeof key !== "number")
    throw new HttpError(400, "invalid session key");
  return String(key).trim();
}
