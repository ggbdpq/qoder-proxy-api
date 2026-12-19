import test from "node:test";
import assert from "node:assert/strict";
import { fakeRoutes, post, sse } from "../helpers/http.ts";
import { decode } from "../../src/providers/gateway/codec.ts";

test("SDK HTTP：仅切换 stream，核对三协议正文、关联 ID、工具、终态和用量", async (t) => {
  const { origin, gw, cli, cloud } = await fakeRoutes(t, "sdk.sse");
  const invocations = t.mock.method(cli, "stream");
  const pair = async (path: string, body: object) => {
    const read = async (stream: boolean) => {
      const res = await post(origin, "/v1/" + path, { ...body, stream });
      assert.equal(res.status, 200);
      assert.match(
        res.headers.get("content-type")!,
        stream ? /text\/event-stream/ : /application\/json/,
      );
      return res.text();
    };
    return { json: JSON.parse(await read(false)), frames: sse(await read(true)) };
  };
  const chat = await pair("chat/completions", {
    model: "local",
    messages: [
      { role: "developer", content: "brief" },
      { role: "user", content: "greet" },
    ],
  });
  const chunks = chat.frames.slice(0, -1);
  assert.equal(chat.frames.at(-1), "[DONE]");
  assert.ok(chunks[0].id.startsWith("chatcmpl_"));
  assert.ok(
    chunks.every(
      (f) => f.id === chunks[0].id && f.model === "ultimate" && f.choices[0].index === 0,
    ),
  );
  assert.equal(chat.json.model, "ultimate");
  assert.deepEqual(chat.json.choices, [
    {
      index: 0,
      message: { role: "assistant", reasoning_content: "need a greeting", content: "Hello, CLI" },
      finish_reason: "stop",
    },
  ]);
  assert.deepEqual(
    chunks.map((f) => f.choices[0].delta),
    [
      { role: "assistant" },
      { reasoning_content: "need a greeting" },
      { content: "Hello" },
      { content: ", CLI" },
      {},
    ],
  );
  assert.deepEqual(
    chunks.map((f) => f.choices[0].finish_reason),
    [null, null, null, null, "stop"],
  );
  assert.deepEqual(chat.json.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
  assert.ok(!chunks.some((f) => f.usage));
  assert.equal(invocations.mock.callCount(), 2);
  assert.deepEqual(invocations.mock.calls[0].arguments[0], invocations.mock.calls[1].arguments[0]);

  const responses = await pair("responses", {
    model: "remote",
    instructions: "简短",
    input: [{ role: "user", content: [{ type: "input_text", text: "问候" }] }],
  });
  const { json, frames } = responses;
  assert.equal(json.model, "bot");
  assert.equal(json.status, "completed");
  assert.equal(json.output_text, "Hello, world");
  assert.deepEqual(json.output, [
    {
      type: "message",
      id: "msg_" + json.id,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: json.output_text, annotations: [] }],
    },
  ]);
  assert.deepEqual(json.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 });
  assert.deepEqual(
    frames.map((f) => f.type ?? f),
    [
      "response.created",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.completed",
      "[DONE]",
    ],
  );
  const id = frames[0].response.id;
  assert.ok(id.startsWith("resp_"));
  for (const f of frames.slice(1, 4)) {
    assert.equal(f.response_id, id);
    assert.equal(f.item_id, "msg_" + id);
    assert.deepEqual([f.output_index, f.content_index], [0, 0]);
  }
  assert.equal(frames[1].delta + frames[2].delta, json.output_text);
  assert.deepEqual(frames[4].response, {
    id,
    object: "response",
    model: "bot",
    status: "completed",
  });
  assert.equal(cloud.state.messages.length, 2);
  assert.deepEqual(cloud.state.messages[0].body, cloud.state.messages[1].body);
  assert.match(JSON.stringify(cloud.state.messages[0].body), /System: 简短.*User: 问候/);

  const tool = {
    name: "lookup",
    input_schema: { type: "object", properties: { city: { type: "string" } } },
  };
  const query = {
    messages: [{ role: "user", content: [{ type: "text", text: "苏州" }] }],
    max_tokens: 100,
    tools: [tool],
  };
  const denied = await post(origin, "/v1/messages", { ...query, model: "local", stream: true });
  assert.equal(denied.status, 400);
  const error = (await denied.json()).error;
  assert.equal(error.type, "invalid_request_error");
  assert.match(error.message, /tools/);
  assert.equal(gw.state.chatRequests.length, 0);
  assert.equal(cloud.state.messages.length, 2);

  const result = await pair("messages", { ...query, model: "fast" });
  const m = result.json;
  const e = result.frames;
  assert.equal(m.model, "Qwen3.7-Plus");
  assert.deepEqual(m.content, [
    { type: "thinking", thinking: "核对地点", signature: "" },
    { type: "text", text: "查询中" },
    { type: "tool_use", id: "call_42", name: "lookup", input: { city: "苏州" } },
  ]);
  assert.equal(m.stop_reason, "tool_use");
  assert.deepEqual(m.usage, { input_tokens: 17, output_tokens: 6 });
  assert.equal(e[0].message.model, m.model);
  assert.deepEqual(
    e.map((f) => f.type),
    [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ],
  );
  assert.deepEqual(
    e.slice(1, -2).map((f) => f.index),
    [0, 0, 0, 1, 1, 1, 2, 2, 2, 2],
  );
  assert.equal(e[2].delta.thinking, m.content[0].thinking);
  assert.equal(e[5].delta.text, m.content[1].text);
  assert.deepEqual(
    { ...e[7].content_block, input: JSON.parse(e[8].delta.partial_json + e[9].delta.partial_json) },
    m.content[2],
  );
  assert.equal(e.at(-2).delta.stop_reason, m.stop_reason);
  assert.equal(gw.state.chatRequests.length, 2);
  for (const req of gw.state.chatRequests) {
    const upstream = JSON.parse(decode(req.body).toString());
    assert.equal(upstream.model_config.key, "qmodel");
    assert.deepEqual(upstream.tools, [
      {
        type: "function",
        function: { name: "lookup", description: "", parameters: tool.input_schema },
      },
    ]);
  }
  assert.deepEqual({ ...e[0].message.usage, ...e.at(-2).usage }, m.usage);
});
