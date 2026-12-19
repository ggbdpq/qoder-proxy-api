import assert from "node:assert/strict";
import test from "node:test";
import { decode } from "../../src/providers/gateway/codec.ts";
import { fakeRoutes, listen, post, sse } from "../helpers/http.ts";
import { loadConfig } from "../../src/config.ts";
import { createServer } from "../../src/server/server.ts";
import { createProviderRegistry } from "../../src/routing/providerRegistry.ts";

const responses = "/v1/responses";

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
