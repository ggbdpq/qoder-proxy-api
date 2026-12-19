// Gateway SSE envelope → Canonical Event。
// envelope：data:{"body":"<json string>","statusCodeValue":200,"statusCode":"OK"}
// body 内为 OpenAI 风格 {choices:[{delta:{role,content,reasoning_content,tool_calls}}]}。
// 流内鉴权失败以 401/403 或 body.code=="105" 出现（HTTP 层仍是 200）。
import { ERROR_CODES, ProviderError } from "../../core/errors.ts";

// 宽松 JSON 记录：动态取值的统一读取形状（值保持 unknown，消费处自行窄化）。
export type JsonRecord = { [key: string]: unknown };

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}

// envelope body 内 provider 实际消费的字段（OpenAI 风格 delta 载荷 + usage 信封）。
export interface GatewayEnvelopeBody {
  [key: string]: unknown;
  code?: unknown;
  message?: unknown;
  error?: { message?: unknown };
  usage?: unknown;
  choices?: unknown;
}

// SSE envelope 外层（data: 行的 JSON）。
interface EnvelopeWrapper {
  statusCodeValue?: number;
  body?: GatewayEnvelopeBody | string | null;
  [key: string]: unknown;
}

export interface ParsedEnvelope {
  done?: boolean;
  authError?: ProviderError;
  error?: ProviderError;
  body?: GatewayEnvelopeBody;
}

// OpenAI 风格 delta 载荷中消费的字段；取值处仍有 typeof/Array.isArray 守卫。
interface GatewayDelta {
  content?: string;
  reasoning_content?: string;
  tool_calls?: GatewayToolCallDelta[];
}

interface GatewayChoiceDelta {
  index?: number;
  finish_reason?: string;
  delta?: GatewayDelta;
}

export interface GatewayToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

function invalidEnvelope(): ParsedEnvelope {
  return {
    error: new ProviderError(
      ERROR_CODES.PROVIDER_PROTOCOL_ERROR,
      "Invalid JSON in gateway stream envelope",
    ),
  };
}

export function parseEnvelope(line: string): ParsedEnvelope | null {
  if (!line?.startsWith("data:")) return null;
  const raw = line.slice(5).trim();
  if (!raw) return null;
  if (raw === "[DONE]") return { done: true };
  let wrapper: EnvelopeWrapper;
  try {
    wrapper = JSON.parse(raw);
  } catch {
    // 保留纯文本心跳，损坏的 JSON 信封不能被当成心跳吞掉。
    return raw.startsWith("{") ? invalidEnvelope() : null;
  }
  if (!wrapper || typeof wrapper !== "object") return null;

  const statusValue = wrapper.statusCodeValue;
  if (statusValue === 401 || statusValue === 403) {
    return {
      authError: new ProviderError(
        ERROR_CODES.PROVIDER_AUTH_ERROR,
        `gateway stream auth error: ${statusValue}`,
      ),
    };
  }

  if (statusValue && statusValue >= 400) {
    const code =
      statusValue === 429 ? ERROR_CODES.PROVIDER_RATE_LIMITED : ERROR_CODES.PROVIDER_PROTOCOL_ERROR;
    return {
      error: new ProviderError(code, "gateway stream HTTP " + statusValue, { status: statusValue }),
    };
  }
  let body = wrapper.body;
  if (typeof body === "string") {
    if (!body.trim()) return null;
    if (body.trim() === "[DONE]") return { done: true };
    try {
      body = JSON.parse(body);
    } catch {
      return invalidEnvelope();
    }
  }
  if (!body || typeof body !== "object") return null;
  if (String(body.code) === "105") {
    return {
      authError: new ProviderError(
        ERROR_CODES.PROVIDER_AUTH_ERROR,
        `gateway stream auth error: login expired`,
      ),
    };
  }
  if (body.error) {
    return {
      error: new ProviderError(ERROR_CODES.PROVIDER_PROTOCOL_ERROR, "gateway stream error"),
    };
  }
  return { body };
}

// 一条 envelope body 的 delta 提取。tool_calls 的 start/end 生命周期由
// provider 流循环维护（index 出现即 start，流结束统一 end）。
export function extractEnvelopeDelta(body: GatewayEnvelopeBody | undefined): {
  text: string;
  thinking: string;
  toolCalls: GatewayToolCallDelta[];
  truncated: boolean;
  finished: boolean;
} {
  const choices: GatewayChoiceDelta[] = Array.isArray(body?.choices) ? body.choices : [];
  const choice = choices[0];
  // Canonical 只有一条回答通道，不能把其他候选的正文和工具参数混入其中。
  if (choices.length > 1 || (choice?.index != null && choice.index !== 0)) {
    throw new ProviderError(
      ERROR_CODES.PROVIDER_PROTOCOL_ERROR,
      "Unexpected gateway choice, only n=1 is supported",
    );
  }
  const delta = choice?.delta;
  return {
    text: typeof delta?.content === "string" ? delta.content : "",
    thinking: typeof delta?.reasoning_content === "string" ? delta.reasoning_content : "",
    toolCalls: Array.isArray(delta?.tool_calls) ? delta.tool_calls.filter(isRecord) : [],
    truncated: choice?.finish_reason === "length",
    finished: !!choice?.finish_reason,
  };
}

// usage 信封（流末尾 choices 为空、usage 有值）：真实样本为
// {prompt_tokens, completion_tokens, completion_tokens_details:{reasoning_tokens}, credits}
export function extractEnvelopeUsage(
  body: GatewayEnvelopeBody | undefined,
): { inputTokens?: number; outputTokens?: number } | null {
  const usage = body?.usage;
  if (!isRecord(usage)) return null;
  function count(n: unknown) {
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  }
  return { inputTokens: count(usage.prompt_tokens), outputTokens: count(usage.completion_tokens) };
}
