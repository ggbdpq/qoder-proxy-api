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
