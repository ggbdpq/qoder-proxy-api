# 01 · Canonical 模型与 Provider Contract

> 事实来源：`src/core/request.ts`、`src/core/events.ts`、`src/core/provider.ts`、
> `src/core/capabilities.ts`、`src/core/aggregate.ts`。类型以源码为准，本文不复制完整定义。

## Canonical Request（`core/request.ts`）

下游协议 → Provider 的统一请求语言。字段与来源协议的映射见
`03-协议适配-openai-anthropic.md`。

| 字段                                            | 类型                     | 说明                                                                                                                              |
| ----------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `model`                                         | string                   | 经路由解析后的目标模型（server 层应用，见 04）                                                                                    |
| `system`                                        | string \| Part[]（可选） | 系统提示，Anthropic 语义                                                                                                          |
| `messages`                                      | Message[]                | `role: system \| user \| assistant \| tool`；content 为 string 或 Part 数组；tool 消息带 `toolCallId`，assistant 可带 `toolCalls` |
| `tools`                                         | Tool[]（可选）           | `name` + 可选 `description` + `inputSchema`                                                                                       |
| `toolChoice`                                    | 可选                     | `"auto" \| "none" \| { name }`                                                                                                    |
| `maxTokens` / `temperature` / `reasoningEffort` | 可选标量                 | `reasoningEffort: low \| medium \| high \| max`                                                                                   |
| `metadata`                                      | Record（可选）           | 透传（如 Anthropic title）                                                                                                        |

TypeScript 网关支持 `text`、`image`、`tool_call`、`tool_result` 和 `thinking` 五种内容块。
图片保留 `url` 或 `data` 与 `mediaType`，工具结果用 `toolCallId` 关联调用。
思考块可带 `signature`，块级缓存标记放在 `providerExtras.cache_control`。
普通文本仍可用字符串表示，`textOf` 只提取正文。
`createProviderContext()` 生成 `ProviderContext`（requestId / conversationId /
cwd / signal），运行上下文一律走 context，不污染消息正文。

## Provider Event（`core/events.ts`）

Provider 私有流事件归一化后的统一语言，9 种可辨识联合（按 `type` 判别）：

| type                   | 载荷                                                | 语义                                          |
| ---------------------- | --------------------------------------------------- | --------------------------------------------- |
| `message.start`        | id?                                                 | 消息开始                                      |
| `text.delta`           | text                                                | 正文增量                                      |
| `thinking.delta`       | text                                                | 思考增量                                      |
| `tool.start`           | index, id, name                                     | 工具调用开始                                  |
| `tool.arguments.delta` | index, json                                         | 工具参数增量（按 index 聚合）                 |
| `tool.end`             | index                                               | 工具调用结束                                  |
| `usage`                | inputTokens?, outputTokens?                         | 用量                                          |
| `message.end`          | stopReason: stop \| tool_use \| length \| cancelled | 结束与停止原因                                |
| `error`                | error: ProviderError                                | 流内错误（Provider 捕获上游异常后发出，不抛） |

## Provider Contract（`core/provider.ts`）

路由层唯一认识的出站接口，保持极小：

```ts
interface QoderProvider {
  id: "gateway" | "cli" | "cloudAgents";
  capabilities(): ProviderCapabilities | Promise<ProviderCapabilities>;
  listModels(): Promise<ProviderModel[]>; // { id, label? }
  stream(request, context): AsyncIterable<ProviderEvent>;
  dispose?(): Promise<void>;
}
```

`assertProvider()` 在注册期 fail fast：缺方法或缺能力键直接 TypeError，
不让坏 Provider 进入路由。

## 能力协商（`core/capabilities.ts`）

`ProviderCapabilities` 九键：streaming / cancellation / sessions(Support3) /
tools(Support3) / thinking(ThinkingSupport) / vision(VisionSupport) /
modelDiscovery / usage / resume。

`assertCapability(capabilities, request)` 是唯一的拒绝路径，**不做隐式降级**：

- 请求带工具定义、调用历史或工具结果，且 `tools === "none"` 时返回 `UNSUPPORTED_CAPABILITY`。
- 请求指定 `reasoningEffort`、`thinkingRequested: true` 或带思考块，且 `thinking === "none"` 时返回 `UNSUPPORTED_CAPABILITY`。可选布尔值 `thinkingRequested` 表示只知道调用方请求了思考，不推断强度。
- 请求含 image part 且 `vision === "none"` → `UNSUPPORTED_CAPABILITY`

能力检查在外发前进行。入站保留签名和缓存标记，各 Provider 对这些字段的实际支持须单独验证。

## 聚合（`core/aggregate.ts`）

非流式的唯一实现：消费 `stream()` 事件流，聚合 text / thinking / toolCalls
（按 index 重装参数分片）/ usage / stopReason，产出 `AggregateResult`。
`error` 事件以抛出 `ProviderError` 的方式结束聚合。Provider 因此不需要
stream 与 non-stream 两套执行语义。
