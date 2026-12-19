import type { ProviderEvent } from "../../../src/core/events.ts";
// WP1 出口映射：thinking-tools.sse 经真实 GatewayProvider normalize → 三个出口（流式 + 非流式）。
// 期望值按 WP1 映射表手写；纯文本路径由 characterization golden 兜住逐字节不变。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { GatewayProvider } from "../../../src/providers/gateway/index.ts";
import { aggregateStream } from "../../../src/core/aggregate.ts";
import { readJsonBody } from "../../../src/server/http.ts";
import type { ProtocolHandlerArgs } from "../../../src/server/http.ts";
import { handleChatCompletions } from "../../../src/protocols/openai/chat.ts";
import { handleResponses } from "../../../src/protocols/openai/responses.ts";
import { handleAnthropicMessages } from "../../../src/protocols/anthropic/messages.ts";
import { createFakeGateway } from "../../helpers/fakeGateway.ts";
import { fakeRoutes, post, sse } from "../../helpers/http.ts";
import { ProviderError } from "../../../src/core/errors.ts";

type Handler = (args: ProtocolHandlerArgs) => Promise<void>;
const MODEL = "Qwen3.7-Max";

async function call(handler: Handler, body: Record<string, unknown>, events?: ProviderEvent[]) {
  const fake = createFakeGateway({ sseFixture: "thinking-tools.sse" });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  const { port: fakePort } = fake.address() as AddressInfo;
  const provider = new GatewayProvider({
    pat: "qoder_pat_fake",
    fetchImpl: (url, init) => {
      const target = new URL(url as string | URL);
      return fetch(`http://127.0.0.1:${fakePort}${target.pathname}${target.search}`, init);
    },
    requestTimeoutMs: 5000,
  });
  const ctx = () => ({ requestId: "r1", signal: new AbortController().signal });
  const server = http.createServer(async (req, res) => {
    await handler({
      req,
      res,
      body: await readJsonBody(req),
      model: MODEL,
      run: {
        stream: (request) =>
          events
            ? (async function* () {
                yield* events;
              })()
            : provider.stream(request, ctx()),
        aggregate: (request) => aggregateStream(provider.stream(request, ctx())),
      },
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    return await res.text();
  } finally {
    server.close();
    fake.close();
  }
}

const chatBody = { messages: [{ role: "user", content: "weather?" }] };
const responsesBody = { input: "weather?" };
const anthropicBody = { max_tokens: 100, messages: [{ role: "user", content: "weather?" }] };
const toolCall = { id: "call_1", name: "get_weather", arguments: '{"city":"Hanoi"}' };

test("egress chat stream: reasoning_content、分片 tool_calls、finish_reason tool_calls", async () => {
  const chunks = sse(await call(handleChatCompletions, { ...chatBody, stream: true }));
  assert.equal(chunks.at(-1), "[DONE]");
  assert.deepEqual(
    chunks
      .slice(0, -1)
      .map((c) => ({ delta: c.choices[0].delta, finish: c.choices[0].finish_reason })),
    [
      { delta: { role: "assistant" }, finish: null },
      { delta: { reasoning_content: "let me think" }, finish: null },
      { delta: { content: "answer" }, finish: null },
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: "" },
            },
          ],
        },
        finish: null,
      },
      { delta: { tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] }, finish: null },
      {
        delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Hanoi"}' } }] },
        finish: null,
      },
      { delta: {}, finish: "tool_calls" },
    ],
  );
});

test("egress chat non-stream: message 带 reasoning_content 与 tool_calls", async () => {
  const body = JSON.parse(await call(handleChatCompletions, chatBody));
  assert.deepEqual(body.choices[0], {
    index: 0,
    message: {
      role: "assistant",
      content: "answer",
      reasoning_content: "let me think",
      tool_calls: [
        {
          id: toolCall.id,
          type: "function",
          function: { name: toolCall.name, arguments: toolCall.arguments },
        },
      ],
    },
    finish_reason: "tool_calls",
  });
});

test("egress responses stream: reasoning item、message、function_call item 依次开合", async () => {
  const events = sse(await call(handleResponses, { ...responsesBody, stream: true }));
  const rs = events[1].item.id;
  const msg = events.find((e) => e.type === "response.output_text.delta").item_id;
  const fc = { id: "fc_call_1", type: "function_call", call_id: "call_1", name: "get_weather" };
  assert.deepEqual(
    events.slice(1, -2).map((e) => {
      const copy = { ...e };
      delete copy.response_id;
      return copy;
    }),
    [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: rs, type: "reasoning", summary: [] },
      },
      {
        type: "response.reasoning_summary_text.delta",
        item_id: rs,
        output_index: 0,
        summary_index: 0,
        delta: "let me think",
      },
      {
        type: "response.reasoning_summary_text.done",
        item_id: rs,
        output_index: 0,
        summary_index: 0,
        text: "let me think",
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: rs,
          type: "reasoning",
          summary: [{ type: "summary_text", text: "let me think" }],
        },
      },
      {
        type: "response.output_text.delta",
        item_id: msg,
        output_index: 1,
        content_index: 0,
        delta: "answer",
      },
      { type: "response.output_text.done", item_id: msg, output_index: 1, content_index: 0 },
      {
        type: "response.output_item.added",
        output_index: 2,
        item: { ...fc, arguments: "", status: "in_progress" },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: fc.id,
        output_index: 2,
        delta: '{"ci',
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: fc.id,
        output_index: 2,
        delta: 'ty":"Hanoi"}',
      },
      {
        type: "response.function_call_arguments.done",
        item_id: fc.id,
        output_index: 2,
        arguments: toolCall.arguments,
      },
      {
        type: "response.output_item.done",
        output_index: 2,
        item: { ...fc, arguments: toolCall.arguments, status: "completed" },
      },
    ],
  );
  assert.equal(events.at(-2).type, "response.completed");
  assert.equal(events.at(-2).response.status, "completed");
  assert.equal(events.at(-1), "[DONE]");
});

test("egress responses non-stream: output 含 reasoning、message、function_call", async () => {
  const body = JSON.parse(await call(handleResponses, responsesBody));
  assert.equal(body.status, "completed");
  assert.equal(body.output_text, "answer");
  assert.deepEqual(
    body.output.map((e: Record<string, unknown>) => {
      const copy = { ...e };
      delete copy.id;
      return copy;
    }),
    [
      { type: "reasoning", summary: [{ type: "summary_text", text: "let me think" }] },
      {
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: "answer", annotations: [] }],
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "get_weather",
        arguments: toolCall.arguments,
        status: "completed",
      },
    ],
  );
});

test("egress anthropic stream: thinking / text / tool_use 三个块与 stop_reason tool_use", async () => {
  const events = sse(await call(handleAnthropicMessages, { ...anthropicBody, stream: true }));
  assert.equal(events[0].type, "message_start");
  assert.deepEqual(events.slice(1), [
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "let me think" },
    },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "answer" } },
    { type: "content_block_stop", index: 1 },
    {
      type: "content_block_start",
      index: 2,
      content_block: { type: "tool_use", id: "call_1", name: "get_weather", input: {} },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: '{"ci' },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: 'ty":"Hanoi"}' },
    },
    { type: "content_block_stop", index: 2 },
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 0 },
    },
    { type: "message_stop" },
  ]);
});

test("egress anthropic non-stream: thinking、text、tool_use 块，input 为解析后的对象", async () => {
  const body = JSON.parse(await call(handleAnthropicMessages, anthropicBody));
  assert.equal(body.stop_reason, "tool_use");
  assert.deepEqual(body.content, [
    { type: "thinking", thinking: "let me think", signature: "" },
    { type: "text", text: "answer" },
    { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Hanoi" } },
  ]);
});

test("多路工具参数可交错到达，各协议应完整还原且只结束一次", async () => {
  for (const n of [2, 4]) {
    const events: ProviderEvent[] = [];
    for (let i = 0; i < n; i++)
      events.push({ type: "tool.start", index: i, id: "call" + i, name: "tool" + i });
    for (const fragment of ['{"i":', "value", "}"])
      for (let i = n - 1; i >= 0; i--)
        events.push({
          type: "tool.arguments.delta",
          index: i,
          json: fragment === "value" ? String(i) : fragment,
        });
    for (let i = n - 1; i >= 0; i--) events.push({ type: "tool.end", index: i });
    events.push({ type: "message.end", stopReason: "tool_use" });
    for (const handler of [handleResponses, handleAnthropicMessages, handleChatCompletions]) {
      const frames = sse(
        await call(handler, { ...chatBody, ...responsesBody, stream: true }, events),
      );
      const args = Array<string>(n).fill("");
      for (const f of frames) {
        if (f.type === "response.function_call_arguments.done") args[f.output_index] = f.arguments;
        if (f.delta?.partial_json) args[f.index] += f.delta.partial_json;
        for (const tool of f.choices?.[0]?.delta?.tool_calls ?? [])
          args[tool.index] += tool.function.arguments;
      }
      assert.deepEqual(
        args,
        Array.from({ length: n }, (_, i) => JSON.stringify({ i })),
        handler.name,
      );
    }
  }
});

test("A 先结束，B 继续收参：按引用各闭合一次，错误不能结束残缺调用", async (t) => {
  const { origin, gateway } = await fakeRoutes(t);
  const events: ProviderEvent[] = [
    { type: "text.delta", text: "前" },
    { type: "tool.start", index: 3, id: "A", name: "first" },
    { type: "tool.start", index: 8, id: "B", name: "second" },
    { type: "tool.arguments.delta", index: 8, json: '{"b":' },
    { type: "tool.arguments.delta", index: 3, json: '{"a":1}' },
    { type: "text.delta", text: "中" },
    { type: "tool.end", index: 3 },
    { type: "thinking.delta", text: "想" },
  ];
  const provider = t.mock.method(gateway, "stream", async function* () {
    yield* events;
  });
  const read = async (path: string) => {
    const r = await post(origin, "/v1/" + path, {
      ...(path === "responses" ? responsesBody : anthropicBody),
      model: "fast",
      stream: true,
    });
    assert.equal(r.status, 200);
    return sse(await r.text());
  };
  events.push({
    type: "error",
    error: new ProviderError("PROVIDER_PROTOCOL_ERROR", "interrupted"),
  });
  const partial = await read("responses");
  assert.equal(partial.at(-1).type, "response.failed");
  assert.deepEqual(
    partial.filter((f) => f.type === "response.output_item.done").map((f) => f.item.call_id),
    ["A"],
  );
  assert.ok(
    !partial.some(
      (f) => f.type === "response.function_call_arguments.done" && f.item_id === "fc_B",
    ),
  );
  const stopped = await read("messages");
  assert.equal(stopped.at(-1).type, "error");
  assert.deepEqual(
    stopped.filter((f) => f.type === "content_block_stop").map((f) => f.index),
    [0, 1],
  );
  const broken = await read("chat/completions");
  assert.ok(broken.at(-2).error);
  assert.equal(broken.at(-1), "[DONE]");
  assert.ok(!broken.some((f) => f.choices?.[0].finish_reason));
  events.pop();
  events.push(
    { type: "tool.arguments.delta", index: 8, json: "2}" },
    { type: "tool.end", index: 8 },
    { type: "message.end", stopReason: "tool_use" },
  );

  const chat = await read("chat/completions");
  const responses = await read("responses");
  const messages = await read("messages");
  assert.equal(provider.mock.callCount(), 6);
  const calls = chat.flatMap((f) => f.choices?.[0].delta.tool_calls ?? []);
  assert.deepEqual(
    calls.map((c) => c.index),
    [0, 1, 1, 0, 1],
  );
  assert.equal(chat.at(-2).choices[0].finish_reason, "tool_calls");
  assert.equal(chat.at(-1), "[DONE]");
  assert.equal(responses.at(-2).type, "response.completed");
  assert.equal(responses.at(-1), "[DONE]");
  assert.equal(messages.at(-2).delta.stop_reason, "tool_use");
  assert.equal(messages.at(-1).type, "message_stop");
  for (const type of ["content_block_start", "content_block_stop"])
    assert.deepEqual(
      messages.filter((f) => f.type === type).map((f) => f.index),
      [0, 1, 2, 3, 4],
    );
  for (const [i, id, name, args] of [
    [0, "A", "first", { a: 1 }],
    [1, "B", "second", { b: 2 }],
  ] as const) {
    const chunks = calls.filter((c) => c.index === i);
    assert.deepEqual(
      chunks.filter((c) => c.id).map((c) => [c.id, c.function.name]),
      [[id, name]],
    );
    assert.deepEqual(JSON.parse(chunks.map((c) => c.function.arguments).join("")), args);
    const block = messages.filter((f) => f.index === i + 1);
    assert.deepEqual(block[0].content_block, { type: "tool_use", id, name, input: {} });
    assert.deepEqual(
      JSON.parse(
        block
          .slice(1, -1)
          .map((f) => f.delta.partial_json)
          .join(""),
      ),
      args,
    );
    const items = responses.filter((f) => f.output_index === i + 1);
    assert.deepEqual(
      items.filter((f) => f.item).map((f) => [f.type, f.item.call_id, f.item.name]),
      [
        ["response.output_item.added", id, name],
        ["response.output_item.done", id, name],
      ],
    );
    assert.ok(items.every((f) => (f.item?.id ?? f.item_id) === items[0].item.id));
    const deltas = items.filter((f) => f.type === "response.function_call_arguments.delta");
    assert.deepEqual(JSON.parse(deltas.map((f) => f.delta).join("")), args);
    assert.deepEqual(
      items
        .filter((f) => f.type === "response.function_call_arguments.done")
        .map((f) => JSON.parse(f.arguments)),
      [args],
    );
    assert.deepEqual(JSON.parse(items.at(-1).item.arguments), args);
  }
  const texts = responses.filter((f) => f.type === "response.output_text.delta");
  assert.deepEqual(
    texts.map((f) => f.delta),
    ["前", "中"],
  );
  assert.equal(new Set(texts.map((f) => f.item_id)).size, 2);
  assert.deepEqual(
    responses.filter((f) => f.type === "response.output_text.done").map((f) => f.item_id),
    texts.map((f) => f.item_id),
  );
});
