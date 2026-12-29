# 03 · 协议适配：OpenAI 与 Anthropic

> 事实来源：`src/protocols/openai/{chat,responses,request,stream}.ts`、
> `src/protocols/anthropic/{messages,request,stream}.ts`。
> wire 形状的最终裁判是 `test/characterization/cloudWire.test.ts` 的 golden 用例。

## 入站解析（下游请求 → CanonicalRequest）

| 端点                                          | 解析要点                                                                                                                                                         |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/v1/chat/completions`（`openai/request.ts`） | `system` 和 `developer` 进入 `system`。`image_url` 转为图片块，`tool_calls` 保留调用 ID 和参数。 |
| `/v1/responses`（`openai/request.ts`）        | `input` 接受字符串或数组，保留 `input_image`、推理摘要、`function_call` 和 `function_call_output`。`instructions` 进入 `system`。 |
| `/v1/messages`（`anthropic/request.ts`）      | 按顺序保留文本、图片、工具调用、工具结果和思考块。Gateway 转发时为同一轮的每个工具结果生成独立的工具消息。 |

入站通过 `server/http.ts` 的 `readJsonBody` 读取 JSON，`requireBearer` 校验下游密钥。
`protocols/content.ts` 提供 `asRecord`、内容块合并和有效输入检查。
body 的动态字段一律 `unknown` + 窄化读取，不信任客户端形状。

### 调用方要检查的字段

- Chat 只支持一个候选答案。省略 `n` 或传 `1`。上游混入其他候选时请求失败，避免把不同答案或工具参数拼在一起。
- Responses 暂不支持 `previous_response_id`。传入非空 ID 会返回 400，每轮请发送完整输入。
- TypeScript 网关向支持视觉的 Gateway 转发用户图片。CLI 和 Cloud 遇到图片会在外发前返回 400。
- 回传工具结果时带上调用历史。Chat 的 `tool_call_id` 对应 `tool_calls[].id`，Responses 用 `call_id` 关联两项，Messages 的 `tool_use_id` 对应 `tool_use.id`。缺少关联 ID 会返回 400。
- 注册工具后，`tool_choice` 可设自动、禁用或指定已声明的名称，使用各协议自己的写法。无法映射的策略（例如 `required`）返回 400。工具回传和选择只在 gateway 假上游核对过。
- Chat 的 `reasoning_effort`、Responses 的 `reasoning.effort` 和 Messages 的 `thinking` 开启请求会触发思考能力检查。Cloud 不支持该能力。其他链路通过检查也不能保证上游执行指定强度或预算。

## 出站流式 wire（Canonical Event → 下游 SSE）

三个协议序列化器各自消费同一条 `ProviderEvent` 流：

- **Chat**（`openai/stream.ts`）：`chat.completion.chunk` 序列；`usage`
  汇总进收尾 chunk（`choices: []`）；结束写 `data: [DONE]`。
- **Responses**（`openai/stream.ts`）：`response.created` →
  `response.output_text.delta`×N → `response.output_text.done` →
  `response.completed`（检查 `status` 是否为 `incomplete`）→ `[DONE]`。
- **Messages**（`anthropic/stream.ts`）：`message_start` →
  `content_block_start` → `content_block_delta`×N → `content_block_stop` →
  `message_delta`（stop_reason + output usage）→ `message_stop`。

usage 聚合的最小公共形状是 `UsageSummary`（`UsageSummary` 只认
Provider `usage` 事件给的 inputTokens/outputTokens）。

## 非流式

`/v1/chat/completions` 与 `/v1/messages` 在 `stream: false`（或缺省）时走
`core/aggregate.ts` 聚合后一次性 JSON 返回（非流式无独立执行路径）。
Responses 端点同理由 protocol 层决定流式与否。

## 错误的出站形状

发头前的错误由 `server/server.ts` 映射，三个端点都返回带 `error` 的 JSON。
流已开始后，Chat 检查 `error`（仍可能收到 `[DONE]`），Responses 检查
`response.failed`，Messages 检查 `error` 事件。连接中断时可能只收到部分帧。
gateway 解析到损坏的 JSON 信封或一批工具中有参数无法解析为 JSON 对象时会报错。
调用方应等到成功终态再执行工具。详见 `05-sse-错误-abort-usage.md`。
