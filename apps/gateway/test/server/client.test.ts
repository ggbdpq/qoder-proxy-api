import assert from "node:assert/strict";
import test from "node:test";
import { decode } from "../../src/providers/gateway/codec.ts";
import { fakeRoutes, listen, post, sse } from "../helpers/http.ts";
import { loadConfig } from "../../src/config.ts";
import { createServer } from "../../src/server/server.ts";
import { createProviderRegistry } from "../../src/routing/providerRegistry.ts";

const chat = "/v1/chat/completions";
const responses = "/v1/responses";
const messages = "/v1/messages";
const question = { role: "user", content: "lookup" };

const fn = { name: "lookup", arguments: '{"n":2}' };
const call = { id: "c1", type: "function", function: fn };
const result = { role: "tool", tool_call_id: "c1", content: "two" };

test("接入 三协议保留图片，纯文本 Provider 在发送前拒绝图片", async (t) => {
  const { origin, gw, cloud } = await fakeRoutes(t);
  const url = "https://x.test/look.png";
  for (const [path, body, expected] of [
    [
      chat,
      { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }] },
      url,
    ],
    [
      responses,
      { input: [{ role: "user", content: [{ type: "input_image", image_url: url }] }] },
      url,
    ],
    [
      messages,
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/png", data: "eA==" } },
            ],
          },
        ],
      },
      "data:image/png;base64,eA==",
    ],
  ] as const) {
    const res = await post(origin, path, { model: "fast", ...body });
    assert.equal(res.status, 200);
    const sent = JSON.parse(decode(gw.state.chatRequests.at(-1)!.body).toString());
    assert.equal(sent.messages[0].contents[0].image_url.url, expected);
    assert.equal(sent.model_config.is_vl, true);
    for (const model of ["remote", "local"]) {
      const rejected = await post(origin, path, { model, ...body });
      assert.equal(rejected.status, 400);
      assert.match((await rejected.json()).error.message, /vision/);
    }
  }
  assert.equal(gw.state.chatRequests.length, 3);
  assert.equal(cloud.state.sessions.length, 0);
});

test("接入 Messages 同一轮的多个工具结果保持关联，不混入用户正文", async (t) => {
  const { origin, gw, cloud } = await fakeRoutes(t);
  const body = {
    messages: [
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "one" }] },
          { type: "tool_result", tool_use_id: "b", content: "two" },
          { type: "text", text: "next" },
        ],
      },
    ],
  };
  assert.equal((await post(origin, messages, { model: "fast", ...body })).status, 200);
  const sent = JSON.parse(decode(gw.state.chatRequests[0].body).toString());
  assert.deepEqual(
    sent.messages.slice(0, 2).map((m: typeof result) => [m.role, m.tool_call_id, m.content]),
    [
      ["tool", "a", "one"],
      ["tool", "b", "two"],
    ],
  );
  assert.deepEqual(sent.messages[2].contents, [{ type: "text", text: "next" }]);
  assert.equal(sent.chat_context.text.text, "next");
  assert.equal((await post(origin, messages, { model: "remote", ...body })).status, 400);
  assert.equal(cloud.state.sessions.length, 0);
});

test("接入 不支持的 Responses 续接与无效工具历史均不发上游", async (t) => {
  const { origin, gw } = await fakeRoutes(t);
  for (const [path, body, reason] of [
    [responses, { input: "x", previous_response_id: "resp_test" }, /previous_response_id/],
    [
      responses,
      { input: [question, { type: "function_call_output", call_id: " ", output: "x" }] },
      /call_id/,
    ],
    [
      chat,
      { messages: [question, { role: "assistant", tool_calls: [{ ...call, id: "" }] }] },
      /function call/,
    ],
    [
      messages,
      {
        messages: [
          question,
          { role: "user", content: [{ type: "tool_result", tool_use_id: " ", content: "x" }] },
        ],
      },
      /tool_use_id/,
    ],
    [
      messages,
      {
        messages: [
          question,
          { role: "assistant", content: [{ type: "tool_use", id: "", name: "lookup" }] },
        ],
      },
      /tool_use/,
    ],
  ] as const) {
    const res = await post(origin, path, { model: "fast", ...body });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, reason);
  }
  assert.equal(gw.state.chatRequests.length, 0);
});

for (const [path, body] of [
  [
    chat,
    { messages: [question, { role: "assistant", content: null, tool_calls: [call] }, result] },
  ],
  [
    responses,
    {
      input: [
        question,
        { type: "function_call", id: "item1", call_id: "c1", ...fn },
        { type: "function_call_output", call_id: "c1", output: "two" },
      ],
    },
  ],
  [
    messages,
    {
      max_tokens: 12,
      messages: [
        question,
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "c1", name: "lookup", input: { n: 2 } }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "two" }] },
          ],
        },
      ],
    },
  ],
] as const) {
  test("接入 工具回传 " + path, async (t) => {
    const { origin, gw } = await fakeRoutes(t);
    const res = await post(origin, path, { model: "fast", ...body });
    assert.equal(res.status, 200);
    assert.equal(gw.state.chatRequests.length, 1);
    const { messages: history } = JSON.parse(decode(gw.state.chatRequests[0].body).toString());
    assert.equal(history[0].contents[0].text, "lookup");
    assert.deepEqual(history[1]?.tool_calls, [call]);
    assert.equal(history[2]?.tool_call_id, "c1");
    assert.equal(history[2]?.content, "two");
    assert.equal(history.length, 3);
    const unsupported = await post(origin, path, { model: "remote", ...body });
    assert.equal(unsupported.status, 400);
  });
}

test("接入 工具回传缺少关联 ID 时在发送前报错", async (t) => {
  const { origin, gw } = await fakeRoutes(t);
  for (const tool_call_id of [undefined, "", "  "]) {
    const res = await post(origin, chat, {
      model: "fast",
      messages: [question, { role: "assistant", tool_calls: [call] }, { ...result, tool_call_id }],
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, /tool_call_id/);
  }
  assert.equal(gw.state.chatRequests.length, 0);
});

const spec = { name: "lookup", parameters: { type: "object" } };
const chatTool = { type: "function", function: spec };
test("接入 工具选择区分禁用、自动与指定名称", async (t) => {
  const { origin, gw } = await fakeRoutes(t);
  for (const [path, body, expected] of [
    [chat, { messages: [question], tools: [chatTool] }, undefined],
    [chat, { messages: [question], tools: [chatTool], tool_choice: "none" }, "none"],
    [
      responses,
      {
        input: "lookup",
        tools: [{ type: "function", ...spec }],
        tool_choice: { type: "function", name: "lookup" },
      },
      { name: "lookup" },
    ],
    [
      messages,
      {
        messages: [question],
        max_tokens: 30,
        tools: [{ name: "lookup", input_schema: spec.parameters }],
        tool_choice: { type: "auto" },
      },
      "auto",
    ],
  ] as const) {
    const res = await post(origin, path, { model: "fast", ...body });
    assert.equal(res.status, 200);
    const sent = JSON.parse(decode(gw.state.chatRequests.at(-1)!.body).toString());
    assert.equal(sent.tools[0].function.name, "lookup");
    assert.deepEqual(sent.tool_choice, expected);
  }
  const unsupported = await post(origin, chat, {
    model: "fast",
    messages: [question],
    tools: [chatTool],
    tool_choice: "required",
  });
  assert.equal(unsupported.status, 400);
  assert.equal(gw.state.chatRequests.length, 4);
});

test("接入 首次发送失败后同键重试，已有历史仍可复用", async (t) => {
  const { origin, agents, cloud, gw } = await fakeRoutes(t);
  const upstream = agents.client.fetch;
  let reject = true;
  agents.client.fetch = async (url, init) => {
    if (reject && init?.method === "POST" && String(url).endsWith("/events")) {
      reject = false;
      return new Response(null, { status: 503 });
    }
    return upstream(url, init);
  };
  const turn = () => post(origin, responses, { model: "remote", input: "next", user: "session" });
  assert.equal((await turn()).status, 500);
  assert.equal(cloud.state.messages.length, 0);
  assert.equal((await turn()).status, 200);
  reject = true;
  assert.equal((await turn()).status, 500);
  assert.equal((await turn()).status, 200);
  assert.deepEqual(cloud.state.archived, ["sess_1"]);
  assert.deepEqual(
    cloud.state.messages.map((m) => m.sessionId),
    ["sess_2", "sess_2"],
  );
  assert.equal(gw.state.chatRequests.length, 0);
});

test("接入 CLI 零退出但空输出不能伪装成功", async (t) => {
  const { origin, gw, cloud } = await fakeRoutes(t);
  for (const stream of [false, true]) {
    const send = (input: string) => post(origin, responses, { model: "local", input, stream });
    const ok = await send("normal");
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /Hello/);
    const response = await send("init-only");
    assert.equal(response.status, 500);
    assert.match((await response.json()).error.message, /stream-json/);
  }
  assert.equal(gw.state.chatRequests.length + cloud.state.sessions.length, 0);
});

function frame(delta: object, finish_reason?: string) {
  return (
    "data: " +
    JSON.stringify({ statusCodeValue: 200, body: { choices: [{ delta, finish_reason }] } })
  );
}

test("接入 gateway 损坏信封不能把两侧文字拼成完整回答", async (t) => {
  const { origin, gateway } = await fakeRoutes(t);
  const send = (stream: boolean) =>
    post(origin, responses, { model: "fast", input: "abc", stream });
  let middle = "data: ping";
  gateway.client.streamEvents = async function* () {
    yield frame({ content: "A" });
    yield middle;
    yield frame({ content: "C" }, "stop");
    yield "data: [DONE]";
  };
  assert.equal((await (await send(false)).json()).output_text, "AC");
  middle = 'data: {"statusCodeValue":200,"body":"[DONE]"}';
  assert.equal((await (await send(false)).json()).output_text, "A");
  for (middle of [
    'data: {"statusCodeValue":200,"body":"{synthetic-broken"}',
    'data: {"body":{"choices":[synthetic-broken',
  ]) {
    const wire = await (await send(true)).text();
    assert.doesNotMatch(wire, /synthetic-broken|response.completed/);
    const frames = sse(wire);
    assert.equal(frames.at(-1).type, "response.failed");
    assert.equal(frames.at(-1).response.error.code, "PROVIDER_PROTOCOL_ERROR");
    assert.equal((await send(false)).status, 500);
  }
});

test("接入 JSON 参数残缺不能生成可执行的工具终态", async (t) => {
  const { origin, gateway } = await fakeRoutes(t);
  let args = '{"n":';
  gateway.client.streamEvents = async function* () {
    yield frame(
      { tool_calls: [{ index: 0, id: "c", function: { name: "lookup", arguments: args } }] },
      "tool_calls",
    );
    yield "data: [DONE]";
  };
  for (const path of [chat, responses, messages]) {
    const send = (stream: boolean) =>
      post(origin, path, {
        model: "fast",
        stream,
        ...(path === responses ? { input: "q" } : { messages: [question], max_tokens: 20 }),
      });
    args = "{}";
    assert.equal((await send(false)).status, 200);
    args = '{"n":';
    const wire = await (await send(true)).text();
    const frames = sse(wire);
    assert.ok(
      frames.some((f) => f.error || f.type === "response.failed"),
      path,
    );
    assert.doesNotMatch(
      wire,
      /arguments\.done|response\.completed|message_stop|"finish_reason":"tool_calls"/,
    );
    assert.equal((await send(false)).status, 500);
  }
});

test("接入 显式路由空目标不能偷偷改为默认模型", async (t) => {
  const { gateway, gw } = await fakeRoutes(t);
  const providerRegistry = createProviderRegistry();
  providerRegistry.register(gateway);
  const server = (model?: unknown) =>
    createServer(
      loadConfig({
        QODER_MODEL_ROUTES: JSON.stringify({ " Qwen3.7-Plus ": { provider: "gateway", model } }),
      }),
      { providerRegistry },
    );
  for (const target of [undefined, "  Qwen3.7-Plus "]) {
    const origin = await listen(t, server(target));
    const res = await post(origin, responses, { model: "Qwen3.7-Plus", input: "q" });
    assert.equal((await res.json()).model, "Qwen3.7-Plus");
    assert.equal(
      JSON.parse(decode(gw.state.chatRequests.at(-1)!.body).toString()).model_config.key,
      "qmodel",
    );
  }
  for (const target of ["  ", "", false, {}, null])
    assert.throws(() => server(target), /QODER_MODEL_ROUTES.*model/);
});

test("接入 无思考能力时必须在建会话前拒绝", async (t) => {
  const { origin, cloud, gw } = await fakeRoutes(t);
  const control = await post(origin, chat, { model: "remote", messages: [question] });
  assert.equal(control.status, 200);
  for (const [path, body] of [
    [chat, { messages: [question], reasoning_effort: "high" }],
    [responses, { input: "q", reasoning: { effort: "low" } }],
    [
      messages,
      {
        messages: [question],
        max_tokens: 2048,
        thinking: { type: "enabled", budget_tokens: 1024 },
      },
    ],
  ] as const) {
    for (const stream of [false, true]) {
      const r = await post(origin, path, { model: "remote", ...body, stream });
      assert.equal(r.status, 400, path);
      assert.match((await r.json()).error.message, /thinking/);
    }
  }
  assert.equal(cloud.state.sessions.length, 1);
  assert.equal(cloud.state.messages.length, 1);
  assert.equal(gw.state.chatRequests.length, 0);
});

test("接入 Cloud 嵌套诊断和内部工具内容不能混进回答", async (t) => {
  const marker = "synthetic-marker";
  const events = [
    { type: "event_delta", metadata: { text: marker } },
    { type: "event_delta", error: { content: marker } },
    {
      type: "agent.message.delta",
      delta: {
        content: [
          { type: "thinking", text: marker },
          { type: "text", text: "ok" },
        ],
      },
    },
    {
      type: "agent.message.delta",
      delta: { content: [{ type: "tool_use", input: { text: marker } }] },
    },
    { type: "agent.message.delta", delta: { text: marker } },
    { type: "session.status_idle" },
  ];
  const wire = events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("");
  const { origin, cloud } = await fakeRoutes(t, undefined, wire);
  for (const stream of [false, true]) {
    const res = await post(origin, responses, { model: "remote", input: "q", stream });
    assert.equal(res.status, 200);
    const text = stream
      ? sse(await res.text())
          .map((f) => f.delta)
          .join("")
      : (await res.json()).output_text;
    assert.equal(text, "ok" + marker);
  }
  assert.equal(cloud.state.messages.length, 2);
});

test("接入 多候选不能合并为一条回答", async (t) => {
  const { origin, gateway, gw } = await fakeRoutes(t);
  const send = (n: number) => post(origin, chat, { model: "fast", messages: [question], n });
  assert.equal((await send(1)).status, 200);
  const rejected = await send(2);
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error.message, /n.*1/);
  assert.equal(gw.state.chatRequests.length, 1);
  const choices = ["left", "right"].map((content, index) => ({
    index,
    delta: { content },
    finish_reason: "stop",
  }));
  for (const alternatives of [choices, [choices[1]]]) {
    gateway.client.streamEvents = async function* () {
      yield "data: " + JSON.stringify({ body: { choices: alternatives } });
    };
    const res = await send(1);
    assert.equal(res.status, 500);
    assert.doesNotMatch(await res.text(), /left|right/);
  }
});
