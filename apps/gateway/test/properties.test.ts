import test from "node:test";
import assert from "node:assert/strict";
import {
  loadConfig,
  normalizeCloudBaseUrl,
  parsePositiveInt,
  publicConfig,
} from "../src/config.ts";
import { extractQoderError, extractTextDelta } from "../src/providers/cloudAgents/normalize.ts";
import {
  CloudAgentsClient as QoderClient,
  SessionStore,
} from "../src/providers/cloudAgents/client.ts";
import { createSseParser, parseSseChunk } from "../src/sse.ts";
import { fakeRoutes, post, sse } from "./helpers/http.ts";

// 确定性 PRNG（mulberry32），保证属性测试可复现且零外部依赖
function createRng(seed = 0x5eed1234) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, arr: T[]) {
  return arr[Math.floor(rng() * arr.length)];
}

function randomString(
  rng: () => number,
  minLen: number,
  maxLen: number,
  alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-_ 中文🚀",
) {
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  const chars = [...alphabet];
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

test("P1: SSE 解析对任意分块边界满足结合律，且忽略注释/空块", () => {
  const rng = createRng(101);
  const eols = ["\n", "\r\n"];

  for (let trial = 0; trial < 100; trial++) {
    const eol = pick(rng, eols);
    const expected = [];
    let wire = "";
    const blockCount = 1 + Math.floor(rng() * 8);

    for (let b = 0; b < blockCount; b++) {
      if (rng() < 0.25) {
        // 心跳注释或空块，不应产出事件
        wire += rng() < 0.5 ? `: keepalive ${b}${eol}${eol}` : `${eol}`;
        continue;
      }
      const id = rng() < 0.5 ? `id_${b}` : "";
      const event = pick(rng, [
        "message",
        "agent.message.delta",
        "agent.message",
        "session.status_idle",
      ]);
      const dataLines = Array.from({ length: 1 + Math.floor(rng() * 3) }, () =>
        randomString(rng, 1, 20, 'abcXYZ0123 {}":,中文'),
      );
      if (id) wire += `id: ${id}${eol}`;
      if (event !== "message" || rng() < 0.5) wire += `event: ${event}${eol}`;
      for (const line of dataLines) wire += `data: ${line}${eol}`;
      wire += eol;
      expected.push({ id, event, data: dataLines.join("\n") });
    }

    // 随机切成 1..15 字节片段（含切在 \r\n\r\n 中间）
    let remainder = "";
    const streamed = [];
    for (let pos = 0; pos < wire.length;) {
      const step = 1 + Math.floor(rng() * 12);
      const res = parseSseChunk(remainder, wire.slice(pos, pos + step));
      remainder = res.remainder;
      streamed.push(...res.events);
      pos += step;
    }

    // 同时验证 O(N) 流式解析器 createSseParser 与单次解析完全一致
    const parser = createSseParser();
    const parserOut = [];
    for (let pos = 0; pos < wire.length;) {
      const step = 1 + Math.floor(rng() * 12);
      parserOut.push(...parser.push(wire.slice(pos, pos + step)));
      pos += step;
    }
    parserOut.push(...parser.flush());

    assert.deepEqual(streamed, expected, `trial ${trial} parseSseChunk mismatch`);
    assert.deepEqual(parserOut, expected, `trial ${trial} createSseParser mismatch`);
    assert.equal(remainder, "");
  }
});

test("P1b: streamEvents 在多字节 UTF-8 被按单字节切分时仍完整还原文本", async () => {
  const payload = 'event: agent.message.delta\ndata: {"delta":{"text":"你好🚀世界"}}\n\n';
  const bytes = new TextEncoder().encode(payload);
  const client = new QoderClient({
    baseUrl: "https://api.qoder.com/api/v1/cloud",
    accessToken: "tok",
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
            c.close();
          },
        }),
      ),
  });
  const events = [];
  for await (const ev of client.streamEvents("s_utf8", undefined)) events.push(ev);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].json, { delta: { text: "你好🚀世界" } });
});

test("P2: normalizeCloudBaseUrl 幂等且对空白/根路径回退到有效默认地址", () => {
  const rng = createRng(202);
  const suffixes = ["", "/", "///", "/api/v1", "/api/v1/", "/api/v1/cloud", "/api/v1/cloud///"];

  for (let i = 0; i < 100; i++) {
    const host = `https://${randomString(rng, 3, 10, "abcdefghijklmnopqrstuvwxyz")}.example.com`;
    const input = `  ${host}${pick(rng, suffixes)}  `;
    const onceNorm = normalizeCloudBaseUrl(input);
    const twiceNorm = normalizeCloudBaseUrl(onceNorm);
    assert.equal(onceNorm, twiceNorm);
    assert.ok(onceNorm.endsWith("/api/v1/cloud"));
    assert.ok(onceNorm.startsWith("https://"));
  }

  for (const blank of ["", "   ", "\t\n", "/", "///"]) {
    const res = normalizeCloudBaseUrl(blank);
    assert.equal(res, "https://api.qoder.com/api/v1/cloud");
  }
});

test("P3: parsePositiveInt 严格拒绝带尾随垃圾、小数、负数与零", () => {
  const rng = createRng(303);
  for (let i = 0; i < 100; i++) {
    const n = 1 + Math.floor(rng() * 100000);
    assert.equal(parsePositiveInt(String(n), 42), n);
    assert.equal(parsePositiveInt(`  ${n}  `, 42), n);
    assert.equal(parsePositiveInt(`${n}abc`, 42), 42);
    assert.equal(parsePositiveInt(`${n}.5`, 42), 42);
    assert.equal(parsePositiveInt(`-${n}`, 42), 42);
  }
  assert.equal(parsePositiveInt("0", 42), 42);
  assert.equal(parsePositiveInt("", 42), 42);
  assert.equal(parsePositiveInt(undefined, 42), 42);
});

test("P7: extractTextDelta 混合 delta + 终态 agent.message 不重复输出", async () => {
  const rng = createRng(707);

  for (let i = 0; i < 100; i++) {
    const pieces = Array.from({ length: 1 + Math.floor(rng() * 6) }, () =>
      randomString(rng, 1, 12, "abcdef012345 中文"),
    );
    const full = pieces.join("");
    const state = {};
    let emitted = "";
    for (const piece of pieces) {
      emitted += extractTextDelta(
        { event: "agent.message.delta", json: { delta: { text: piece } } },
        state,
      );
    }
    // 终态全量消息紧随其后，不应再重复输出
    emitted += extractTextDelta(
      { event: "agent.message", json: { content: [{ type: "text", text: full }] } },
      state,
    );
    assert.equal(emitted, full, `trial ${i} duplicated full text`);
  }
});
test("区分工具事件、上游自动重试和终止错误", () => {
  assert.equal(extractQoderError({ event: "tool.error", data: "recoverable" }), null);
  for (const type of ["retrying", "terminal", "exhausted"]) {
    const json = { type: "session.error", error: { message: "busy", retry_status: { type } } };
    assert.equal(extractQoderError({ json }), type === "retrying" ? null : "busy");
  }
  assert.ok(extractQoderError({ event: "error", data: "" }));
});

test("全量快照之间夹有 delta 时不重复输出", () => {
  const state = {};
  const full = (text: string) =>
    extractTextDelta({ event: "agent.message", json: { text } }, state);
  assert.equal(full("A"), "A");
  assert.equal(extractTextDelta({ json: { delta: { text: "B" } } }, state), "B");
  assert.equal(full("ABC"), "C");
});

test("空分片不能打断 CRLF", () => {
  const parser = createSseParser();
  const events = ["data: A\r", "", "\ndata: B\n\n"].flatMap((chunk) => parser.push(chunk));
  assert.deepEqual(
    events.map((e) => e.data),
    ["A\nB"],
  );
});

test("P10: publicConfig 永不泄露 qoderAccessToken 或 proxyApiKey", () => {
  const rng = createRng(1010);
  for (let i = 0; i < 100; i++) {
    const token = `pat_${randomString(rng, 16, 32, "abcdefghijklmnopqrstuvwxyz0123456789")}`;
    const apiKey = `key_${randomString(rng, 16, 32, "abcdefghijklmnopqrstuvwxyz0123456789")}`;
    const cfg = loadConfig({
      QODER_ACCESS_TOKEN: token,
      PROXY_API_KEY: apiKey,
      QODER_AGENT_ID: `agent_${randomString(rng, 12, 20, "abcdef0123456789")}`,
      QODER_ENVIRONMENT_ID: `env_${randomString(rng, 12, 20, "abcdef0123456789")}`,
    });
    const serialized = JSON.stringify(publicConfig(cfg));
    assert.equal(serialized.includes(token), false);
    assert.equal(serialized.includes(apiKey), false);
  }
});

test("模型名不继承 Object.prototype，配置数值不越界", () => {
  for (const id of Object.getOwnPropertyNames(Object.prototype)) {
    const cfg = loadConfig({ QODER_MODEL_ID: id });
    assert.deepEqual(Object.keys(publicConfig(cfg).models), [id]);
  }
  for (const n of [65536, 2147483648, 4294967296, Number.MAX_SAFE_INTEGER]) {
    const cfg = loadConfig({ PORT: String(n), QODER_REQUEST_TIMEOUT_MS: String(n) });
    assert.equal(cfg.port, 8320);
    if (n > 2147483647) assert.equal(cfg.requestTimeoutMs, 600000);
  }
});

test("Qoder 增量和全量按消息 ID 去重，不吞掉不同消息的相同正文", async () => {
  const rng = createRng(187);
  const frames = [];
  let expected = "";
  for (let i = 0; i < 80; i++) {
    const id = "evt_" + i;
    const text = pick(rng, ["hello", "hello!", "你好", "🚀"]);
    expected += text;
    if (rng() < 0.6) {
      frames.push({ type: "event_start", event: { type: "agent.message", id } });
      for (const ch of text)
        frames.push({
          type: "event_delta",
          event_id: id,
          delta: { content: { type: "text", text: ch } },
        });
    }
    const full = { type: "agent.message", id, content: [{ type: "text", text }] };
    frames.push(full, full);
  }
  frames.push({ type: "session.status_idle" });
  const wire = frames
    .map((f) => "event: " + f.type + "\ndata: " + JSON.stringify(f) + "\n\n")
    .join("");
  let streamUrl = new URL("http://example.test"),
    cursor;
  const client = new QoderClient({
    baseUrl: "http://example.test",
    accessToken: "test",
    fetchImpl: async (url, init) => {
      if (init?.method === "POST")
        return new Response('{"data":[{"id":"evt_user","type":"user.message"}]}');
      streamUrl = new URL(String(url));
      cursor = new Headers(init?.headers).get("last-event-id");
      return new Response(wire);
    },
  });
  let output = "";
  const result = await client.runTurn({
    sessionId: "s",
    prompt: "x",
    isNewSession: true,
    onDelta: (d) => {
      output += d;
    },
  });
  assert.equal(result, expected);
  assert.equal(output, expected);
  assert.equal(cursor, "evt_user");
  assert.equal(streamUrl.searchParams.get("event_deltas[]"), "agent.message");
});

test("超深嵌套增量不会导致调用栈溢出，控制事件不输出正文", () => {
  let data: unknown = { text: "text" };
  for (let i = 0; i < 15000; i++) data = { child: data };
  assert.equal(extractTextDelta({ event: "delta", json: data }), "text");
  for (const event of ["user.message", "agent.thinking", "agent.tool_use", "session.updated"]) {
    assert.equal(extractTextDelta({ event, json: { type: event, delta: { text: "secret" } } }), "");
  }
});

test("无效 Agent 版本在创建前失败，正整数版本按数字发送", async () => {
  const versions: unknown[] = [];
  const client = new QoderClient({
    baseUrl: "http://example.test",
    accessToken: "test",
    fetchImpl: async (_, init) => {
      versions.push(JSON.parse(String(init?.body)).agent.version);
      return new Response('{"id":"s"}');
    },
  });
  const create = (agentVersion: unknown) =>
    client.createSession({ modelId: "m", agentId: "a", environmentId: "e", agentVersion });
  for (const v of [0, -1, NaN, "abc", "1.2", 2 ** 53]) await assert.rejects(create(v), /version/);
  for (const v of [1, "12", undefined]) assert.equal(await create(v), "s");
  assert.deepEqual(versions, [1, 12, undefined]);
});

test("已完成消息的迟到增量不得污染下一条消息", () => {
  const state = {};
  const next = (id: string, text: string) =>
    extractTextDelta({ json: { type: "event_delta", event_id: id, delta: { text } } }, state);
  const full = (id: string, text: string) =>
    extractTextDelta({ json: { type: "agent.message", id, text } }, state);
  for (let i = 0; i < 50; i++) {
    const a = "a" + i,
      b = "b" + i;
    assert.equal(full(a, "yes"), "yes");
    assert.equal(next(b, "y"), "y");
    assert.equal(next(a, "yes"), "");
    assert.equal(full(a, "yes"), "");
    assert.equal(full(b, "yes"), "es");
  }
});

test("每种换行在任意边界及空分片下均保留事件顺序", () => {
  for (const end of ["\n", "\r\n", "\r"]) {
    const wire = ["data: a", "", "data: b", "", ""].join(end);
    for (let i = 0; i <= wire.length; i++) {
      const chunks = [wire.slice(0, i), "", wire.slice(i)];
      const parser = createSseParser();
      const parsed = chunks.flatMap((chunk) => parser.push(chunk));
      assert.deepEqual(
        parsed.map((e) => e.data),
        ["a", "b"],
      );
      let remainder = "";
      const out = [];
      for (const chunk of chunks) {
        const result = parseSseChunk(remainder, chunk);
        out.push(...result.events);
        remainder = result.remainder;
      }
      assert.deepEqual(out, parsed);
    }
  }
});

test("上游地址不接受内嵌凭证、查询参数或片段，错误响应不回显凭证", async () => {
  for (const url of [
    "https://user:key@example.org",
    "https://example.org?token=secret",
    "https://example.org#secret",
  ]) {
    assert.throws(() => loadConfig({ QODER_API_BASE_URL: url }), /QODER_API_BASE_URL/);
  }
  for (const status of [200, 401, 500]) {
    const client = new QoderClient({
      baseUrl: "https://example.org",
      accessToken: "secret",
      fetchImpl: async () => new Response("Bearer secret", { status }),
    });
    await assert.rejects(
      client.requestJson("/"),
      (err) => err instanceof Error && !err.message.includes("secret"),
    );
  }
});

test("缓存容量为零或已满时，按最近访问顺序淘汰", () => {
  for (const maxEntries of [0, 1, 5, 10]) {
    const store = new SessionStore({ maxEntries });
    for (let i = 0; i < 100; i++) {
      store.set(String(i), String(i));
      assert.equal(store.sessions.size, Math.min(i + 1, maxEntries));
      assert.equal(store.get(String(i - maxEntries)), null);
    }
  }
});

test("Cloud 消息交错时仅补各自未输出的后缀", () => {
  for (let count = 2; count < 25; count++) {
    const state = {};
    for (let i = 0; i < count; i++) {
      assert.equal(
        extractTextDelta(
          { json: { type: "event_delta", event_id: String(i), delta: { text: String(i) } } },
          state,
        ),
        String(i),
      );
    }
    for (let i = count - 1; i >= 0; i--) {
      const full = { json: { type: "agent.message", id: String(i), text: i + "!" } };
      assert.equal(extractTextDelta(full, state), "!");
      assert.equal(extractTextDelta(full, state), "");
    }
  }
});

test("HTTP SSE 整块、单字节和种子分块：多行 JSON、长参数和正文逐项等价", async (t) => {
  const args = JSON.stringify({ q: "长🚀".repeat(1024) });
  const data = [
    '{"delta":\n{"text":"中文🚀"}}',
    JSON.stringify({ type: "agent.tool_use", arguments: args }),
    '{"delta":{"text":"结束"}}',
    '{"type":"session.status_idle"}',
  ];
  const types = [
    "agent.message.delta",
    "agent.tool_use",
    "agent.message.delta",
    "session.status_idle",
  ];
  const expected = data.map((d, i) => ({
    id: "e" + i,
    event: types[i],
    data: d,
    json: JSON.parse(d),
  }));
  const wire = expected
    .map((e) =>
      [
        "id: " + e.id,
        "event: " + e.event,
        ...e.data.split("\n").map((d) => "data: " + d),
        "",
        "",
      ].join("\r\n"),
    )
    .join("");
  const { origin, agents, cloud } = await fakeRoutes(t, undefined, wire);
  const client = agents.client;
  const fetchUpstream = client.fetch;
  const source = client.streamEvents.bind(client);
  const decoded: unknown[] = [];
  client.streamEvents = async function* (...a) {
    for await (const event of source(...a)) {
      decoded.push(event);
      yield event;
    }
  };
  for (const mode of ["whole", "byte", "seed"]) {
    const rng = createRng(817);
    client.fetch = async (url, init) => {
      const res = await fetchUpstream(url, init);
      if (!String(url).includes("/events/stream")) return res;
      const bytes = new Uint8Array(await res.arrayBuffer());
      assert.deepEqual(bytes, new TextEncoder().encode(wire));
      let i = 0;
      return new Response(
        new ReadableStream({
          pull(c) {
            if (i >= bytes.length) return c.close();
            const n =
              mode === "whole" ? bytes.length : mode === "byte" ? 1 : 1 + Math.floor(rng() * 97);
            c.enqueue(bytes.subarray(i, i + n));
            i += n;
          },
        }),
      );
    };
    decoded.length = 0;
    const res = await post(origin, "/v1/messages", {
      model: "remote",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      max_tokens: 100,
    });
    assert.equal(res.status, 200);
    const frames = sse(await res.text());
    assert.deepEqual(decoded, expected, mode);
    assert.deepEqual(
      frames.filter((f) => f.type === "content_block_delta").map((f) => f.delta.text),
      ["中文🚀", "结束"],
    );
    assert.equal(frames.at(-1).type, "message_stop");
  }
  assert.equal(cloud.state.messages.length, 3);
});
