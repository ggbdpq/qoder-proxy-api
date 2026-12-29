import { ERROR_CODES, ProviderError } from "./errors.ts";
import type { CanonicalContentPart, CanonicalRequest } from "./request.ts";

// Provider 能力声明。能力协商的唯一事实来源：
// 遇到不支持的能力必须显式报错，禁止静默丢弃 tools / thinking / image 输入。

export type Support3 = "native" | "emulated" | "none";
export type ThinkingSupport = "native" | "text" | "none";
export type VisionSupport = "native" | "attachment" | "none";
export type ModelDiscovery = "dynamic" | "configured" | "static";
export type UsageSupport = "native" | "estimated" | "none";

export interface ProviderCapabilities {
  streaming: boolean;
  cancellation: boolean;
  sessions: Support3;
  tools: Support3;
  thinking: ThinkingSupport;
  vision: VisionSupport;
  modelDiscovery: ModelDiscovery;
  usage: UsageSupport;
  resume: "native" | "none";
}

export const CAPABILITY_KEYS = new Set([
  "streaming",
  "cancellation",
  "sessions",
  "tools",
  "thinking",
  "vision",
  "modelDiscovery",
  "usage",
  "resume",
]);

export function defaultCapabilities(): ProviderCapabilities {
  return {
    streaming: false,
    cancellation: false,
    sessions: "none",
    tools: "none",
    thinking: "none",
    vision: "none",
    modelDiscovery: "static",
    usage: "none",
    resume: "none",
  };
}

// 拒绝路径只看 provider 显式声明，不做任何隐式降级。
export function assertCapability(
  capabilities: ProviderCapabilities,
  request: CanonicalRequest,
): void {
  function hasPart(type: CanonicalContentPart["type"]) {
    const contains = (content: CanonicalRequest["system"]) =>
      Array.isArray(content) && content.some((part) => part.type === type);
    return contains(request.system) || request.messages.some((m) => contains(m.content));
  }
  if (
    capabilities.tools === "none" &&
    (request.tools?.length ||
      request.messages.some((m) => m.role === "tool" || m.toolCalls?.length) ||
      hasPart("tool_call") ||
      hasPart("tool_result"))
  ) {
    throw new ProviderError(
      ERROR_CODES.UNSUPPORTED_CAPABILITY,
      "provider does not support tools; remove tools and tool history or switch provider",
    );
  }
  if (
    capabilities.thinking === "none" &&
    (request.reasoningEffort || request.thinkingRequested || hasPart("thinking"))
  ) {
    throw new ProviderError(
      ERROR_CODES.UNSUPPORTED_CAPABILITY,
      "provider does not support thinking; remove the reasoning or thinking option or switch provider",
    );
  }
  if (capabilities.vision === "none" && hasPart("image")) {
    throw new ProviderError(
      ERROR_CODES.UNSUPPORTED_CAPABILITY,
      "provider does not support vision; remove image content or switch provider",
    );
  }
}
