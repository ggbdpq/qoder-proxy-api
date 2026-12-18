// Provider Contract：路由层唯一认识的出站适配器接口。
// 保持极小：id / capabilities / listModels / stream / dispose。
// 非流式由 core/aggregate.ts 统一聚合 stream() 实现，Provider 不再写第二套执行路径。

import { CAPABILITY_KEYS } from "./capabilities.ts";
import type { ProviderCapabilities } from "./capabilities.ts";
import type { CanonicalRequest, ProviderContext } from "./request.ts";
import type { ProviderEvent } from "./events.ts";

export interface ProviderModel {
  id: string;
  label?: string;
}

export type ProviderKind =
  | "qoder-gateway"
  | "qoder-cli"
  | "qoder-cloudAgents"
  | "openai-compatible"
  | "anthropic-compatible";

export interface GatewayProvider {
  id: string;
  kind: ProviderKind;
  label: string;
  capabilities: () => ProviderCapabilities | Promise<ProviderCapabilities>;
  listModels: () => Promise<ProviderModel[]>;
  stream: (request: CanonicalRequest, context: ProviderContext) => AsyncIterable<ProviderEvent>;
  dispose?: () => Promise<void>;
}

export type QoderProvider = GatewayProvider;

// 注册期校验：缺方法或缺能力键直接 fail fast，不让坏 Provider 进入路由。
export function assertProvider(provider: QoderProvider): QoderProvider {
  if (!provider || typeof provider !== "object") {
    throw new TypeError("provider must be an object");
  }
  for (const method of ["capabilities", "listModels", "stream"] as const) {
    if (typeof provider[method] !== "function") {
      throw new TypeError(`provider "${provider.id ?? "?"}" is missing ${method}()`);
    }
  }
  if (!provider.id?.trim()) throw new TypeError("provider id is empty");
  const caps = provider.capabilities();
  // 注册是同步的，异步能力由合同测试验证。
  if (caps instanceof Promise) return provider;
  for (const key of CAPABILITY_KEYS) {
    if (!caps || !Object.hasOwn(caps, key)) {
      throw new TypeError(`provider "${provider.id ?? "?"}" capabilities missing "${key}"`);
    }
  }
  return provider;
}
