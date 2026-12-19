// CloudAgentsProvider 行为测试：合同套件 + 与旧 runTurn 路径的差分对照。
import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import type { AddressInfo } from "node:net";
import { CloudAgentsProvider } from "../../src/providers/cloudAgents/index.ts";
import { CloudAgentsClient, SessionStore } from "../../src/providers/cloudAgents/client.ts";
import { aggregateStream } from "../../src/core/aggregate.ts";
import { ProviderError } from "../../src/core/errors.ts";
import type { CanonicalRequest } from "../../src/core/request.ts";
import type { TextDeltaEvent, MessageEndEvent, ErrorEvent } from "../../src/core/events.ts";
import { runProviderContract } from "../contracts/providerContract.ts";
import { createFakeCloud } from "../helpers/fakeCloud.ts";
import { fakeRoutes, listen, post, sse } from "../helpers/http.ts";
import { createServer } from "../../src/server/server.ts";
import { loadConfig } from "../../src/config.ts";
import type { ProviderContext } from "../../src/core/request.ts";

interface StartProviderOptions {
  fixture?: string;
  createSessionStatus?: number;
  holdStream?: boolean;
}

async function startProvider({
  fixture = "deltas.sse",
  createSessionStatus = 200,
  holdStream = false,
}: StartProviderOptions = {}) {
  const fake = createFakeCloud({ fixture, createSessionStatus, holdStream });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  const { port } = fake.address() as AddressInfo;
  const provider = new CloudAgentsProvider({
    client: new CloudAgentsClient({
      baseUrl: `http://127.0.0.1:${port}/api/v1/cloud`,
      accessToken: "tok",
      requestTimeoutMs: 5000,
    }),
    sessionStore: new SessionStore({ ttlMs: 60000 }),
    modelMap: {
      cc: {
        modelId: "cc",
        agentId: "agent_test_123456",
        environmentId: "env_test_654321",
        title: "test",
        metadata: {},
      },
    },
    archiveEphemeralSessions: true,
  });
  return {
    provider,
    fake,
    close() {
      fake.close();
    },
  };
}

const ccRequest = (extra: Partial<CanonicalRequest> = {}): CanonicalRequest => ({
  model: "cc",
  messages: [{ role: "user", content: "hi" }],
  ...extra,
});

test("contract: cloudAgents provider satisfies the provider contract", async () => {
  const { provider, close } = await startProvider();
  try {
    await runProviderContract({
      provider,
      scenarios: {
        stream: {
          request: ccRequest(),
          expect(events) {
            assert.deepEqual(
              events.map((event) => event.type),
              ["message.start", "text.delta", "text.delta", "message.end"],
            );
            assert.equal((events[1] as TextDeltaEvent).text, "Hello");
            assert.equal((events[2] as TextDeltaEvent).text, ", world");
            assert.equal((events[3] as MessageEndEvent).stopReason, "stop");
          },
        },
        unsupported: { request: ccRequest({ tools: [{ name: "t", inputSchema: {} }] }) },
      },
    });
  } finally {
    close();
  }
});

test("cloudAgents: aggregation matches legacy runTurn output (differential)", async () => {
  const { provider, fake, close } = await startProvider();
  try {
    const legacy = await provider.client.runTurn({
      sessionId: "sess_direct",
      prompt: "hi",
      isNewSession: true,
    });
    const result = await aggregateStream(
      provider.stream(ccRequest(), { requestId: "r1", signal: new AbortController().signal }),
    );
    assert.equal(result.text, legacy);
    assert.equal(result.text, "Hello, world");
    assert.ok(fake.state.streamRequests >= 1);
  } finally {
    close();
  }
});

test("cloudAgents: same conversationId reuses one session, different ids do not", async () => {
  const { provider, fake, close } = await startProvider();
  const ctx = (conversationId: string) => ({
    requestId: conversationId,
    conversationId,
    signal: new AbortController().signal,
  });
  try {
    for (let i = 0; i < 2; i += 1) {
      await aggregateStream(provider.stream(ccRequest(), ctx("conv-1")));
    }
    await aggregateStream(provider.stream(ccRequest(), ctx("conv-2")));
    assert.equal(fake.state.sessions.length, 2);
    assert.equal(fake.state.messages.length, 3);
  } finally {
    close();
  }
});

test("cloudAgents: ephemeral session archived after stream completes", async () => {
  const { provider, fake, close } = await startProvider();
  try {
    await aggregateStream(
      provider.stream(ccRequest(), { requestId: "r1", signal: new AbortController().signal }),
    );
    assert.equal(fake.state.archived.length, 1);
  } finally {
    close();
  }
});

test("cloudAgents: upstream session failure maps to ProviderError with original message", async () => {
  const { provider, close } = await startProvider({ createSessionStatus: 500 });
  try {
    await assert.rejects(
      () =>
        aggregateStream(
          provider.stream(ccRequest(), { requestId: "r1", signal: new AbortController().signal }),
        ),
      (error) =>
        error instanceof ProviderError &&
        error.code === "PROVIDER_UNAVAILABLE" &&
        /Qoder HTTP 500/.test(error.message),
    );
  } finally {
    close();
  }
});

test("cloudAgents: upstream session.error event becomes PROVIDER_PROTOCOL_ERROR", async () => {
  const { provider, close } = await startProvider({ fixture: "error.sse" });
  try {
    await assert.rejects(
      () =>
        aggregateStream(
          provider.stream(ccRequest(), { requestId: "r1", signal: new AbortController().signal }),
        ),
      (error) =>
        error instanceof ProviderError &&
        error.code === "PROVIDER_PROTOCOL_ERROR" &&
        error.message === "agent crashed",
    );
  } finally {
    close();
  }
});

test("cloudAgents: full-text events aggregate exactly once", async () => {
  const { provider, close } = await startProvider({ fixture: "fulltext.sse" });
  try {
    const result = await aggregateStream(
      provider.stream(ccRequest(), { requestId: "r1", signal: new AbortController().signal }),
    );
    assert.equal(result.text, "full text answer");
  } finally {
    close();
  }
});

test("cloudAgents: listModels exposes configured aliases", async () => {
  const { provider, close } = await startProvider();
  try {
    assert.deepEqual(await provider.listModels(), [{ id: "cc", label: "test" }]);
  } finally {
    close();
  }
});

test("cloudAgents: unknown model maps to MODEL_NOT_FOUND", async () => {
  const { provider, close } = await startProvider();
  try {
    await assert.rejects(
      () =>
        aggregateStream(
          provider.stream(
            { model: "nope", messages: [{ role: "user", content: "hi" }] },
            { requestId: "r1", signal: new AbortController().signal },
          ),
        ),
      (error) => error instanceof ProviderError && error.code === "MODEL_NOT_FOUND",
    );
  } finally {
    close();
  }
});

test("cloudAgents: abort mid-stream ends with PROVIDER_ABORTED", async () => {
  const { provider, close } = await startProvider({ holdStream: true });
  try {
    const controller = new AbortController();
    const iterator = provider
      .stream(ccRequest(), { requestId: "r1", signal: controller.signal })
      [Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal((first.value as ErrorEvent).type, "message.start");
    controller.abort();
    const step = await iterator.next();
    assert.equal(step.done, false);
    assert.equal((step.value as ErrorEvent).type, "error");
    assert.equal((step.value as ErrorEvent).error.code, "PROVIDER_ABORTED");
  } finally {
    close();
  }
});

test("同键并发轮次串行且模型隔离", async () => {
  const { provider, fake, close } = await startProvider();
  provider.modelMap.alt = { ...provider.modelMap.cc, modelId: "alt" };
  const ctx = { requestId: "test", conversationId: "shared", signal: new AbortController().signal };
  const send = (model: string) => aggregateStream(provider.stream(ccRequest({ model }), ctx));
  try {
    await Promise.all([send("cc"), send("cc"), send("alt"), send("cc")]);
    assert.equal(fake.state.sessions.length, 2);
    const counts = fake.state.sessions.map(
      (s) => fake.state.messages.filter((m) => m.sessionId === s.id).length,
    );
    assert.deepEqual(counts.sort(), [1, 3]);
  } finally {
    close();
  }
});

test("复用会话缺少可靠游标时不发送新消息", async () => {
  for (const data of [[], [{}], [{ id: " " }], null]) {
    let sent = false;
    const client = new CloudAgentsClient({
      baseUrl: "http://fake",
      accessToken: "test",
      fetchImpl: async (_, init) => {
        if (init?.method === "POST") sent = true;
        return Response.json({ data });
      },
    });
    await assert.rejects(client.runTurn({ sessionId: "old", prompt: "next" }), /history|event id/);
    assert.equal(sent, false);
  }
});

test("同文两条消息：快照只补本条后缀，迟到增量不重发，SSE 和聚合一致", async (t) => {
  const expected = "答🚀答🚀";
  const delta = (id: string, text: string) => ({
    type: "event_delta",
    event_id: id,
    delta: { text },
  });
  const full = (id: string) => ({ type: "agent.message", message: { id, text: "答🚀" } });
  const wire = [
    delta("a", "答"),
    full("a"),
    delta("b", "答"),
    full("a"),
    delta("a", "迟到"),
    full("b"),
    full("b"),
    delta("b", "迟到"),
    { type: "session.status_idle" },
  ]
    .map((frame, i) => `id: wire_${i}\nevent: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
    .join("");
  const { origin, cloud } = await fakeRoutes(t, undefined, wire);
  for (const stream of [true, false]) {
    const res = await post(origin, "/v1/chat/completions", {
      model: "remote",
      stream,
      messages: [{ role: "user", content: "再问一次" }],
    });
    assert.equal(res.status, 200);
    if (stream) {
      const data = sse(await res.text());
      assert.equal(data.pop(), "[DONE]");
      const choices = data.map((d) => d.choices[0]);
      assert.equal(choices.at(-1).finish_reason, "stop");
      assert.deepEqual(choices.map((c) => c.delta.content).filter(Boolean), [
        "答",
        "🚀",
        "答",
        "🚀",
      ]);
      assert.equal(choices.map((c) => c.delta.content).join(""), expected);
    } else assert.equal((await res.json()).choices[0].message.content, expected);
  }
  assert.equal(cloud.state.streamRequests, 2);
  assert.deepEqual(
    cloud.state.messages.map((m) => m.body),
    Array(2).fill({
      events: [{ type: "user.message", content: [{ type: "text", text: "User: 再问一次" }] }],
    }),
  );
});

test("B 取消应立即退出，C 仍等 A，同会话另一模型可以先完成", { timeout: 10000 }, async (t) => {
  const { provider, fake, close } = await startProvider();
  t.after(close);
  provider.modelMap.alt = { ...provider.modelMap.cc, modelId: "alt" };
  const origin = await listen(t, createServer(loadConfig({}), { cloudAgentsProvider: provider }));
  const occupied = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const stream = provider.client.streamEvents.bind(provider.client);
  let first = true;
  provider.client.streamEvents = async function* (...args) {
    if (first) {
      first = false;
      occupied.resolve();
      await release.promise;
    }
    yield* stream(...args);
  };
  const entered = Promise.withResolvers<AbortSignal>();
  const queued = Promise.withResolvers<void>();
  const run = provider.stream.bind(provider);
  const finished: string[] = [];
  provider.stream = async function* (request: CanonicalRequest, ctx: ProviderContext) {
    const name = String(request.messages[0].content);
    if (name === "B") entered.resolve(ctx.signal);
    if (name === "C") queued.resolve();
    try {
      yield* run(request, ctx);
    } finally {
      finished.push(name);
    }
  };
  const send = async (name: string, model = "cc", signal?: AbortSignal) => {
    const res = await post(
      origin,
      "/v1/chat/completions",
      { model, user: "shared", messages: [{ role: "user", content: name }] },
      signal,
    );
    assert.equal(res.status, 200);
    assert.equal((await res.json()).choices[0].message.content, "Hello, world");
  };
  const a = send("A");
  await occupied.promise;
  const cancel = new AbortController();
  const b = assert.rejects(send("B", "cc", cancel.signal), { name: "AbortError" });
  const signal = await entered.promise;
  const aborted = once(signal, "abort");
  cancel.abort();
  await Promise.all([aborted, b]);
  const c = send("C");
  await queued.promise;
  await send("D", "alt");
  const before = finished.slice();
  const ids = fake.state.messages.map((m) => m.sessionId);
  release.resolve();
  await Promise.all([a, c]);
  assert.deepEqual(before, ["B", "D"]);
  assert.deepEqual(ids, ["sess_1", "sess_2"]);
  assert.deepEqual(finished, ["B", "D", "A", "C"]);
  assert.deepEqual(
    fake.state.messages.map((m) => m.body),
    ["A", "D", "C"].map((name) => ({
      events: [{ type: "user.message", content: [{ type: "text", text: "User: " + name }] }],
    })),
  );
  assert.deepEqual(
    fake.state.messages.map((m) => m.sessionId),
    ["sess_1", "sess_2", "sess_1"],
  );
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.equal(provider["turns"].size, 0);
  assert.deepEqual(fake.state.archived, []);
});

test("临时会话断开：上游 signal 和连接终止，归档一次", { timeout: 10000 }, async (t) => {
  const { provider, fake, close } = await startProvider({ holdStream: true });
  t.after(close);
  const origin = await listen(t, createServer(loadConfig({}), { cloudAgentsProvider: provider }));
  const streaming = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const archived = Promise.withResolvers<void>();
  let timer: NodeJS.Timeout | undefined;
  fake.on("request", (req, res) => {
    if (!req.url?.includes("/events/stream")) return;
    timer = setTimeout(() => closed.reject(Error("upstream still running")), 5000);
    res.on("close", () => {
      clearTimeout(timer);
      timer = undefined;
      closed.resolve();
    });
    streaming.resolve();
  });
  const fetches = t.mock.method(provider.client, "fetch");
  const archive = provider.client.archiveSession.bind(provider.client);
  provider.client.archiveSession = async (id) => {
    await archive(id);
    archived.resolve();
  };
  const controller = new AbortController();
  const res = await post(
    origin,
    "/v1/messages",
    { model: "cc", messages: ccRequest().messages, max_tokens: 12, stream: true },
    controller.signal,
  );
  assert.equal(res.status, 200);
  await streaming.promise;
  const upstream = fetches.mock.calls.find((c) =>
    String(c.arguments[0]).includes("/events/stream"),
  )!.arguments[1]!.signal!;
  assert.equal(upstream.aborted, false);
  controller.abort();
  await Promise.all([closed.promise, archived.promise]);
  assert.equal(upstream.aborted, true);
  assert.equal(timer, undefined);
  assert.deepEqual(fake.state.archived, ["sess_1"]);
  assert.equal(provider.sessions.sessions.size, 0);
  assert.equal(provider["turns"].size, 0);
});
