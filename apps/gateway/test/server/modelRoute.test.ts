// server 层模型路由集成测试：显式路由的 model 必须真正应用到 CanonicalRequest，
// 直通模型名原样传给默认 provider（README「显式路由是唯一路由方式」的服务端语义）。
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServer } from "../../src/server/server.ts";
import { createProviderRegistry } from "../../src/routing/providerRegistry.ts";
import { parseModelRoutes } from "../../src/routing/modelRouter.ts";
import { loadConfig } from "../../src/config.ts";
import type { CanonicalRequest, ProviderContext } from "../../src/core/request.ts";
import type { ProviderEvent } from "../../src/core/events.ts";
import { fakeRoutes, post } from "../helpers/http.ts";
import { decode } from "../../src/providers/gateway/codec.ts";

// 记录 stream() 收到的 model：路由是否真正生效的唯一裁判。
class RecordingProvider {
  id = "recording";
  seenModels: string[] = [];

  capabilities() {
    return {
      streaming: true,
      cancellation: true,
      sessions: "none",
      tools: "none",
      thinking: "none",
      vision: "none",
      modelDiscovery: "static",
      usage: "none",
      resume: "none",
    } as const;
  }

  async listModels() {
    return [{ id: "target-model" }];
  }

  async *stream(
    request: CanonicalRequest,
    _context: ProviderContext,
  ): AsyncIterable<ProviderEvent> {
    this.seenModels.push(request.model);
    yield { type: "text.delta", text: "ok" };
    yield { type: "message.end", stopReason: "stop" };
  }
}

async function startServer(routes: Record<string, { provider: string; model: string }>) {
  const provider = new RecordingProvider();
  const registry = createProviderRegistry();
  registry.register(provider as never);
  const server = createServer(loadConfig(), {
    providerRegistry: registry,
    modelRoutes: parseModelRoutes({ routesJson: JSON.stringify(routes) }),
    defaultProviderId: "recording",
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    provider,
    port,
    close() {
      server.close();
    },
  };
}

test("server: explicit route rewrites the model before it reaches the provider", async () => {
  const { provider, port, close } = await startServer({
    "route-alias": { provider: "recording", model: "target-model" },
  });
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: JSON.stringify({
        model: "route-alias",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(provider.seenModels, ["target-model"]);
  } finally {
    close();
  }
});

test("server: passthrough model name reaches the default provider unchanged", async () => {
  const { provider, port, close } = await startServer({});
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: JSON.stringify({
        model: "passthrough-x",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(provider.seenModels, ["passthrough-x"]);
  } finally {
    close();
  }
});

test("HTTP 路由：配置别名、直通、能力拒绝和推理失败均不改道", async (t) => {
  const { origin, gw, cloud, cli } = await fakeRoutes(t);
  const calls = t.mock.method(cli, "stream");
  const counts = () => [
    gw.state.chatRequests.length,
    calls.mock.callCount(),
    cloud.state.messages.length,
  ];
  const send = async (model: string, status = 200, content = "hi", tools?: unknown) => {
    const r = await post(origin, "/v1/chat/completions", {
      model,
      messages: [{ role: "user", content }],
      tools,
    });
    const body = await r.json();
    assert.equal(r.status, status, JSON.stringify(body));
    return body;
  };
  const catalog = await fetch(origin + "/v1/models");
  assert.equal(catalog.status, 200);
  await catalog.json();
  assert.deepEqual(counts(), [0, 0, 0]);
  assert.equal(gw.state.modelListRequests, 1);
  assert.equal((await send("fast")).model, "Qwen3.7-Plus");
  assert.equal((await send("GLM-5.3")).model, "GLM-5.3");
  assert.deepEqual(
    gw.state.chatRequests.map((c) => JSON.parse(decode(c.body).toString()).model_config.key),
    ["qmodel", "gmodel"],
  );
  const local = await send("local", 200, "echo-settings");
  assert.equal(local.model, "ultimate");
  assert.equal(JSON.parse(local.choices[0].message.content)[0], "ultimate");
  assert.equal((await send("remote")).model, "bot");
  assert.equal(
    (cloud.state.sessions[0].body as { metadata: { model: string } }).metadata.model,
    "bot",
  );
  assert.deepEqual(counts(), [2, 1, 1]);
  const missing = await send("absent", 400);
  assert.match(JSON.stringify(missing.error), /QODER_MODEL_ROUTES/);
  const unsupported = await send("remote", 400, "hi", [
    { type: "function", function: { name: "lookup" } },
  ]);
  assert.match(unsupported.error.message, /tools/);
  assert.deepEqual(counts(), [2, 1, 1]);
  assert.equal((await send("local", 500, "exit3")).error.type, "server_error");
  assert.deepEqual(counts(), [2, 2, 1]);
  assert.equal(gw.state.modelListRequests, 1);
});

test("目录异常、空列表、静态兜底、缓存与恢复只在切换时诊断", async (t) => {
  const { origin, gw, cli, gateway, cloud } = await fakeRoutes(t);
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.join(" ")));
  const list = async () => {
    const res = await fetch(origin + "/v1/models");
    assert.equal(res.status, 200);
    const { object, data } = await res.json();
    assert.equal(object, "list");
    return data.map((row: { id: string; created: number }) => {
      assert.deepEqual(row, {
        id: row.id,
        created: row.created,
        object: "model",
        owned_by: "qoder-proxy-api",
      });
      return row.id;
    }) as string[];
  };
  const fail = async () => {
    throw Error("SECRET_CATALOG");
  };
  const cliList = t.mock.method(cli, "listModels", fail);
  gateway.catalog.ttlMs = 0;
  const upstream = t.mock.method(gateway.catalog, "fetchModels", fail);
  const partial = await list();
  assert.ok(
    partial.includes("bot") && partial.includes("Kimi-K3") && !partial.includes("ultimate"),
  );
  assert.deepEqual(await list(), partial);
  assert.equal(warnings.length, 2);
  assert.match(warnings.join("\n"), /cli.*failed/);
  assert.match(warnings.join("\n"), /gateway.*static/);
  cliList.mock.mockImplementation(async () => []);
  await list();
  assert.match(warnings.at(-1)!, /cli.*empty/);
  cliList.mock.restore();
  upstream.mock.restore();
  assert.ok((await list()).includes("ultimate"));
  assert.match(warnings.join("\n"), /cli.*recovered/);
  assert.match(warnings.join("\n"), /gateway.*recovered/);
  t.mock.method(gateway.catalog, "fetchModels", async () => []);
  assert.ok(!(await list()).includes("Kimi-K3"));
  assert.match(warnings.at(-1)!, /empty.*cache/);
  assert.doesNotMatch(warnings.join("\n"), /SECRET_CATALOG/);
  assert.deepEqual([gw.state.chatRequests.length, cloud.state.messages.length], [0, 0]);
});
