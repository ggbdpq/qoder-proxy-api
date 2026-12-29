// GatewayProvider：Qoder Client Gateway 私有协议的出站适配器（实验性）。
// 上游细节全部吸收在本目录内；协议事实来自公开逆向参考实现，
// 未经真实账号验证（计划文档 U3/U4 风险），能力声明保守 + 注记。
import { randomUUID } from "node:crypto";
import { ERROR_CODES, ProviderError, toProviderError } from "../../core/errors.ts";
import { assertCapability } from "../../core/capabilities.ts";
import { textOf } from "../../core/request.ts";
import type { ProviderCapabilities } from "../../core/capabilities.ts";
import type {
  CanonicalRequest,
  ProviderContext,
  CanonicalMessage,
  ImagePart,
} from "../../core/request.ts";
import type { ProviderEvent } from "../../core/events.ts";
import type { ProviderModel } from "../../core/provider.ts";
import { GATEWAY_REGIONS, GatewayAuth, gatewayEndpoints } from "./auth.ts";
import type { GatewayEndpoints, GatewayRegion } from "./auth.ts";
import { GatewayClient } from "./client.ts";
import { ModelCatalog, extractCatalog, resolveModelKey } from "./models.ts";
import type { GatewayModel } from "./models.ts";
import { newChatTemplate } from "./chatTemplate.ts";
import type {
  GatewayChatTemplate,
  GatewayContentPart,
  GatewayResponseMeta,
  GatewayWireMessage,
} from "./chatTemplate.ts";
import { extractEnvelopeDelta, extractEnvelopeUsage, parseEnvelope } from "./normalize.ts";

export class GatewayProvider {
  id = "gateway";
  kind = "qoder-gateway" as const;
  label = "Qoder Gateway";

  defaultModel: string;
  auth: GatewayAuth;
  endpoints: GatewayEndpoints;
  client: GatewayClient;
  catalog: ModelCatalog;

  constructor({
    pat,
    fetchImpl = globalThis.fetch,
    region = GATEWAY_REGIONS.cn,
    requestTimeoutMs = 600000,
    modelCacheTtlMs = 600000,
    defaultModel = "",
    auth,
    client,
  }: {
    pat?: string;
    fetchImpl?: typeof globalThis.fetch;
    region?: GatewayRegion;
    requestTimeoutMs?: number;
    modelCacheTtlMs?: number;
    defaultModel?: string;
    auth?: GatewayAuth;
    client?: GatewayClient;
  } = {}) {
    // 客户端未指定模型时的兜底（如 QODER_GATEWAY_DEFAULT_MODEL=Qwen3.8-Flash）；
    // 未配置则用目录里的 is_default 项。
    this.defaultModel = String(defaultModel || "").trim();
    this.auth = auth || new GatewayAuth({ pat, fetchImpl, region, requestTimeoutMs });
    this.endpoints = gatewayEndpoints(region);
    this.client =
      client ||
      new GatewayClient({
        auth: this.auth,
        endpoints: this.endpoints,
        fetchImpl,
        requestTimeoutMs,
      });
    this.catalog = new ModelCatalog({
      ttlMs: modelCacheTtlMs,
      fetchModels: async () => {
        const raw = await this.client.getJson(this.endpoints.modelList);
        return extractCatalog(raw);
      },
    });
  }

  capabilities(): ProviderCapabilities {
    // 2026-09-29 真实账号端到端验证：text/thinking/usage 已确认（reasoning_content
    // 增量 + 流末 usage 信封）；tools/vision 通道仍未消融验证，漂移时首先怀疑。
    return {
      streaming: true,
      cancellation: true,
      sessions: "none",
      tools: "native",
      thinking: "native",
      vision: "native",
      modelDiscovery: "dynamic",
      usage: "native",
      resume: "none",
    };
  }

  async listModels(): Promise<(ProviderModel & { upstreamKey: string; vision: boolean })[]> {
    const catalog = await this.catalog.get();
    return catalog
      .filter((model) => model.enabled)
      .map((model) => ({
        id: model.displayName,
        label: model.displayName,
        upstreamKey: model.key,
        vision: model.vision,
      }));
  }

  async *stream(
    request: CanonicalRequest,
    context: ProviderContext,
  ): AsyncGenerator<ProviderEvent> {
    assertCapability(this.capabilities(), request);
    let model: GatewayModel | null | undefined;
    try {
      const catalog = await this.catalog.get();
      const requested =
        !request.model || request.model === "default"
          ? this.defaultModel || "default"
          : request.model;
      model = resolveModelKey(catalog, requested);
      if (!model) {
        throw new ProviderError(
          ERROR_CODES.MODEL_NOT_FOUND,
          `unknown gateway model: ${request.model}`,
        );
      }
    } catch (error) {
      yield { type: "error", error: toProviderError(error, context.signal) };
      return;
    }

    const body = buildChatRequestBody(request, model);
    const openTools = new Map<number, string>();
    let truncated = false;
    let pending = false;
    let inputTokens = 0,
      outputTokens = 0;

    try {
      for await (const line of this.client.streamEvents(this.endpoints.chatSse, body, {
        signal: context.signal,
      })) {
        const parsed = parseEnvelope(line);
        if (!parsed) continue;
        if (parsed.done) {
          pending = false;
          break;
        }
        if (parsed.authError) {
          yield { type: "error", error: parsed.authError };
          return;
        }
        if (parsed.error) {
          yield { type: "error", error: parsed.error };
          return;
        }
        const delta = extractEnvelopeDelta(parsed.body);
        if (delta.text || delta.thinking || delta.toolCalls.length) pending = true;
        if (delta.finished) pending = false;
        if (delta.truncated) truncated = true;
        if (delta.thinking) yield { type: "thinking.delta", text: delta.thinking };
        if (delta.text) yield { type: "text.delta", text: delta.text };
        for (const call of delta.toolCalls) {
          const index = typeof call.index === "number" ? call.index : 0;
          if (!openTools.has(index)) {
            openTools.set(index, "");
            yield {
              type: "tool.start",
              index,
              id: call.id || `call_${index}`,
              name: call.function?.name || "",
            };
          }
          if (typeof call.function?.arguments === "string" && call.function.arguments) {
            openTools.set(index, openTools.get(index)! + call.function.arguments);
            yield { type: "tool.arguments.delta", index, json: call.function.arguments };
          }
        }
        const usage = extractEnvelopeUsage(parsed.body);
        if (usage) {
          inputTokens = usage.inputTokens ?? inputTokens;
          outputTokens = usage.outputTokens ?? outputTokens;
          yield { type: "usage", inputTokens, outputTokens };
        }
      }
      if (pending) {
        throw new ProviderError(
          ERROR_CODES.PROVIDER_PROTOCOL_ERROR,
          "gateway stream ended without finish_reason or [DONE]",
        );
      }
      // 同一批调用全部校验通过后再结束，避免已关闭的调用被提前执行。
      for (const args of openTools.values()) {
        if (!validToolArguments(args)) {
          throw new ProviderError(
            ERROR_CODES.PROVIDER_PROTOCOL_ERROR,
            "Invalid or incomplete gateway tool arguments",
          );
        }
      }
      for (const index of [...openTools.keys()].sort((a, b) => a - b)) {
        yield { type: "tool.end", index };
      }
      yield {
        type: "message.end",
        stopReason: truncated ? "length" : openTools.size ? "tool_use" : "stop",
      };
    } catch (error) {
      yield { type: "error", error: toProviderError(error, context.signal) };
    }
  }
}

function validToolArguments(args: string): boolean {
  try {
    const value: unknown = JSON.parse(args);
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

// CanonicalRequest → gateway chat body。消息映射遵循参考实现的 wire 形状：
// user 用 contents parts，assistant/tool 用结构化 content。
export function buildChatRequestBody(
  request: CanonicalRequest,
  model: GatewayModel,
): GatewayChatTemplate {
  const body = newChatTemplate();
  const now = Date.now();
  body.request_id = randomUUID();
  body.request_set_id = randomUUID();
  body.chat_record_id = body.request_id;
  body.session_id = randomUUID();
  body.business.id = randomUUID();
  body.business.begin_at = now;

  body.model_config.key = model.key;
  body.model_config.is_reasoning = true;
  body.chat_context.extra.modelConfig.key = model.key;
  body.chat_context.extra.modelConfig.is_reasoning = true;
  body.aliyun_user_type = "personal_standard";

  const prompt = latestUserText(request);
  body.chat_context.text.text = prompt;
  body.chat_context.extra.originalContent.text = prompt;
  body.business.name = prompt.slice(0, 30);

  body.messages = mapMessages(request);
  if (body.messages.some((m) => m.contents?.some((p) => p.type === "image_url"))) {
    body.model_config.is_vl = true;
    body.chat_context.extra.modelConfig.is_vl = true;
  }
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description || "",
        parameters: tool.inputSchema ?? {},
      },
    }));
    if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice;
  }
  return body;
}

function blankResponseMeta(): GatewayResponseMeta {
  return {
    id: "",
    usage: {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      completion_tokens_details: { reasoning_tokens: 0 },
      prompt_tokens_details: { cached_tokens: 0 },
    },
  };
}

function latestUserText(request: CanonicalRequest): string {
  for (let i = (request.messages ?? []).length - 1; i >= 0; i -= 1) {
    if (request.messages[i]?.role === "user") {
      const text = textOf(request.messages[i]).trim();
      if (text) return text;
    }
  }
  return "";
}

function imageWireUrl(part: ImagePart): string {
  if (part.url) return part.url;
  if (part.data) return part.mediaType ? `data:${part.mediaType};base64,${part.data}` : part.data;
  const legacy = part.source?.url ?? part.source?.data;
  return typeof legacy === "string" ? legacy : "";
}

function mapMessages(request: CanonicalRequest): GatewayWireMessage[] {
  const rebuilt: GatewayWireMessage[] = [];
  function addResult(content: string, id?: string) {
    const entry: GatewayWireMessage = {
      role: "tool",
      content,
      response_meta: blankResponseMeta(),
      reasoning_content_signature: "",
    };
    if (id) entry.tool_call_id = id;
    rebuilt.push(entry);
  }
  const messages: CanonicalMessage[] = request.system
    ? [{ role: "system", content: request.system }, ...request.messages]
    : request.messages;
  for (const message of messages) {
    const text = textOf(message);
    const blocks = typeof message.content === "string" ? [] : message.content;
    if (message.role === "tool") {
      const result = blocks.find((part) => part.type === "tool_result");
      addResult(result?.content ?? text, result?.toolCallId ?? message.toolCallId);
      continue;
    }
    if (message.role === "user") {
      // Messages 的同一轮可以同时包含多个工具结果、图片和下一条用户指令。
      const parts: GatewayContentPart[] = [];
      for (const part of blocks) {
        if (part.type === "tool_result") addResult(part.content, part.toolCallId);
        if (part.type === "image") {
          const url = imageWireUrl(part);
          if (url) parts.push({ type: "image_url", image_url: { url } });
        }
      }
      if (text.trim()) parts.push({ type: "text", text });
      if (!parts.length) continue;
      rebuilt.push({
        role: "user",
        content: "",
        contents: parts,
        response_meta: blankResponseMeta(),
      });
      continue;
    }
    if (!text.trim() && !message.toolCalls?.length) continue;
    const entry: GatewayWireMessage = {
      role: message.role === "assistant" ? "assistant" : message.role,
      content: text,
      response_meta: blankResponseMeta(),
      reasoning_content_signature: "",
    };
    if (message.toolCalls?.length) {
      entry.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      }));
    }
    rebuilt.push(entry);
  }
  return rebuilt;
}
