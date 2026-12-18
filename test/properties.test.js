import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { loadConfig, normalizeCloudBaseUrl, parsePositiveInt, publicConfig } from '../src/config.js';
import { extractQoderError, extractTextDelta, formatMessagesAsPrompt } from '../src/openai.js';
import { QoderClient, SessionStore } from '../src/qoder-client.js';
import { createServer } from '../src/server.js';
import { createSseParser, parseSseChunk } from '../src/sse.js';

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

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function randomString(rng, minLen, maxLen, alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789-_ 中文🚀') {
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  const chars = [...alphabet];
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

function makeTestConfig(overrides = {}) {
  return {
    host: '127.0.0.1',
    port: 0,
    proxyApiKey: '',
    qoderAccessToken: 'secret-qoder-token-999',
    qoderApiBaseUrl: 'https://api.qoder.com/api/v1/cloud',
    requestTimeoutMs: 5000,
    archiveEphemeralSessions: true,
    sessionTtlMs: 60000,
    modelMap: { cc: { modelId: 'cc', agentId: 'agent_1234567890', environmentId: 'env_1234567890', title: 't', metadata: {} } },
    ...overrides,
  };
}

async function withServer(config, deps, fn) {
  const server = createServer(config, deps);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}

test('P1: SSE 解析对任意分块边界满足结合律，且忽略注释/空块', () => {
  const rng = createRng(101);
  const eols = ['\n', '\r\n'];

  for (let trial = 0; trial < 100; trial++) {
    const eol = pick(rng, eols);
    const expected = [];
    let wire = '';
    const blockCount = 1 + Math.floor(rng() * 8);

    for (let b = 0; b < blockCount; b++) {
      if (rng() < 0.25) {
        // 心跳注释或空块，不应产出事件
        wire += rng() < 0.5 ? `: keepalive ${b}${eol}${eol}` : `${eol}`;
        continue;
      }
      const id = rng() < 0.5 ? `id_${b}` : '';
      const event = pick(rng, ['message', 'agent.message.delta', 'agent.message', 'session.status_idle']);
      const dataLines = Array.from({ length: 1 + Math.floor(rng() * 3) }, () =>
        randomString(rng, 1, 20, 'abcXYZ0123 {}":,中文')
      );
      if (id) wire += `id: ${id}${eol}`;
      if (event !== 'message' || rng() < 0.5) wire += `event: ${event}${eol}`;
      for (const line of dataLines) wire += `data: ${line}${eol}`;
      wire += eol;
      expected.push({ id, event, data: dataLines.join('\n') });
    }

    // 随机切成 1..15 字节片段（含切在 \r\n\r\n 中间）
    let remainder = '';
    const streamed = [];
    for (let pos = 0; pos < wire.length; ) {
      const step = 1 + Math.floor(rng() * 12);
      const res = parseSseChunk(remainder, wire.slice(pos, pos + step));
      remainder = res.remainder;
      streamed.push(...res.events);
      pos += step;
    }

    // 同时验证 O(N) 流式解析器 createSseParser 与单次解析完全一致
    const parser = createSseParser();
    const parserOut = [];
    for (let pos = 0; pos < wire.length; ) {
      const step = 1 + Math.floor(rng() * 12);
      parserOut.push(...parser.push(wire.slice(pos, pos + step)));
      pos += step;
    }
    parserOut.push(...parser.flush());

    assert.deepEqual(streamed, expected, `trial ${trial} parseSseChunk mismatch`);
    assert.deepEqual(parserOut, expected, `trial ${trial} createSseParser mismatch`);
    assert.equal(remainder, '');
  }
});

test('P1b: streamEvents 在多字节 UTF-8 被按单字节切分时仍完整还原文本', async () => {
  const payload = 'event: agent.message.delta\ndata: {"delta":{"text":"你好🚀世界"}}\n\n';
  const bytes = new TextEncoder().encode(payload);
  const client = new QoderClient({
    baseUrl: 'https://api.qoder.com/api/v1/cloud',
    accessToken: 'tok',
    fetchImpl: async () => ({
      ok: true,
      body: (async function* () {
        for (let i = 0; i < bytes.length; i++) yield bytes.subarray(i, i + 1);
      })(),
    }),
  });
  const events = [];
  for await (const ev of client.streamEvents('s_utf8')) events.push(ev);
  assert.equal(events.length, 1);
  assert.equal(events[0].json.delta.text, '你好🚀世界');
});

test('P2: normalizeCloudBaseUrl 幂等且对空白/根路径回退到有效默认地址', () => {
  const rng = createRng(202);
  const suffixes = ['', '/', '///', '/api/v1', '/api/v1/', '/api/v1/cloud', '/api/v1/cloud///'];

  for (let i = 0; i < 100; i++) {
    const host = `https://${randomString(rng, 3, 10, 'abcdefghijklmnopqrstuvwxyz')}.example.com`;
    const input = `  ${host}${pick(rng, suffixes)}  `;
    const onceNorm = normalizeCloudBaseUrl(input);
    const twiceNorm = normalizeCloudBaseUrl(onceNorm);
    assert.equal(onceNorm, twiceNorm);
    assert.ok(onceNorm.endsWith('/api/v1/cloud'));
    assert.ok(onceNorm.startsWith('https://'));
  }

  for (const blank of ['', '   ', '\t\n', '/', '///']) {
    const res = normalizeCloudBaseUrl(blank);
    assert.equal(res, 'https://api.qoder.com/api/v1/cloud');
  }
});

test('P3: parsePositiveInt 严格拒绝带尾随垃圾、小数、负数与零', () => {
  const rng = createRng(303);
  for (let i = 0; i < 100; i++) {
    const n = 1 + Math.floor(rng() * 100000);
    assert.equal(parsePositiveInt(String(n), 42), n);
    assert.equal(parsePositiveInt(`  ${n}  `, 42), n);
    assert.equal(parsePositiveInt(`${n}abc`, 42), 42);
    assert.equal(parsePositiveInt(`${n}.5`, 42), 42);
    assert.equal(parsePositiveInt(`-${n}`, 42), 42);
  }
  assert.equal(parsePositiveInt('0', 42), 42);
  assert.equal(parsePositiveInt('', 42), 42);
  assert.equal(parsePositiveInt(undefined, 42), 42);
});

test('P4: 未知模型名（含 Object.prototype 属性）一律返回 HTTP 400 而非 500', async () => {
  const fakeQoder = {
    async createSession() { return 'sess_x'; },
    async runTurn() { return 'ok'; },
    async archiveSession() {},
  };
  const cfg = makeTestConfig();

  await withServer(cfg, { qoderClient: fakeQoder }, async (baseUrl) => {
    for (const badModel of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty', 'nonexistent']) {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: badModel, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 400, `model=${badModel} should be 400`);
    }
  });
});

test('P5: 非对象 JSON body 与 /v1/responses 空输入一律返回 HTTP 400', async () => {
  const fakeQoder = {
    async createSession() { return 'sess_x'; },
    async runTurn() { return 'ok'; },
    async archiveSession() {},
  };
  const cfg = makeTestConfig();

  await withServer(cfg, { qoderClient: fakeQoder }, async (baseUrl) => {
    for (const raw of ['null', '123', '"hello"', '[]', 'true']) {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: raw,
      });
      assert.equal(res.status, 400, `body=${raw} should return 400`);
    }

    for (const badInput of ['', '   ', [{ role: 'user', content: '' }], [{ role: 'user', content: '   ' }]]) {
      const res = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'cc', input: badInput }),
      });
      assert.equal(res.status, 400, `responses input=${JSON.stringify(badInput)} should return 400`);
    }
  });
});

test('P6: SSE 流式过程中上游报错不触发 ERR_HTTP_HEADERS_SENT 崩溃', async () => {
  const failingQoder = {
    async createSession() { return 'sess_fail'; },
    async runTurn({ onDelta }) {
      onDelta?.('partial');
      throw new Error('upstream boom');
    },
    async archiveSession() {},
  };
  const cfg = makeTestConfig();

  await withServer(cfg, { qoderClient: failingQoder }, async (baseUrl) => {
    const cases = [
      ['/v1/chat/completions', { model: 'cc', stream: true, messages: [{ role: 'user', content: 'hi' }] }],
      ['/v1/responses', { model: 'cc', stream: true, input: 'hi' }],
      ['/v1/messages', { model: 'cc', stream: true, messages: [{ role: 'user', content: 'hi' }] }],
    ];
    for (const [path, body] of cases) {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /upstream boom/, `${path} should serialize error event in SSE stream`);
    }
  });
});

test('P7: extractTextDelta 混合 delta + 终态 agent.message 不重复输出；无 running 前置的 delta 不丢弃', async () => {
  const rng = createRng(707);

  for (let i = 0; i < 100; i++) {
    const pieces = Array.from({ length: 1 + Math.floor(rng() * 6) }, () =>
      randomString(rng, 1, 12, 'abcdef012345 中文')
    );
    const full = pieces.join('');
    const state = {};
    let emitted = '';
    for (const piece of pieces) {
      emitted += extractTextDelta({ event: 'agent.message.delta', json: { delta: { text: piece } } }, state);
    }
    // 终态全量消息紧随其后，不应再重复输出
    emitted += extractTextDelta({ event: 'agent.message', json: { content: [{ type: 'text', text: full }] } }, state);
    assert.equal(emitted, full, `trial ${i} duplicated full text`);
  }

  // QoderClient.runTurn: delta 先于或无 session.status_running 时不得被静默丢弃
  const sseBody = new TextEncoder().encode(
    'event: output_text.delta\ndata: {"delta":{"text":"hello"}}\n\n' +
    'event: session.status_idle\ndata: {"status":"idle"}\n\n'
  );
  const client = new QoderClient({
    baseUrl: 'https://api.qoder.com/api/v1/cloud',
    accessToken: 'tok',
    fetchImpl: async (url) => {
      if (url.includes('/events/stream')) {
        return { ok: true, body: (async function* () { yield sseBody; })() };
      }
      return { ok: true, text: async () => JSON.stringify({ data: [] }) };
    },
  });
  const out = await client.runTurn({ sessionId: 's1', prompt: 'hi', isNewSession: true });
  assert.equal(out, 'hello');
});

test('P8: SessionStore 自动淘汰过期项防止无限增长，且并发同 sessionKey 只建一次会话', async () => {
  let now = 1000;
  const store = new SessionStore({ ttlMs: 100, now: () => now, maxEntries: 50 });
  for (let i = 0; i < 200; i++) {
    now += 10;
    store.set(`k_${i}`, `s_${i}`);
  }
  assert.ok(store.sessions.size <= 50, `expected bounded SessionStore, got ${store.sessions.size}`);

  let createCalls = 0;
  const turns = [];
  const slowQoder = {
    async createSession() {
      createCalls++;
      await new Promise((r) => setTimeout(r, 20));
      return `sess_${createCalls}`;
    },
    async runTurn({ sessionId, isNewSession }) {
      turns.push(isNewSession);
      await new Promise((resolve) => setTimeout(resolve, 10));
      turns.push('done');
      return sessionId;
    },
    async archiveSession() {},
  };
  const cfg = makeTestConfig();

  await withServer(cfg, { qoderClient: slowQoder }, async (baseUrl) => {
    const reqInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-qoder-session-id': 'shared-key' },
      body: JSON.stringify({ model: 'cc', messages: [{ role: 'user', content: 'hi' }] }),
    };
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/v1/chat/completions`, reqInit).then((r) => r.json()),
      fetch(`${baseUrl}/v1/chat/completions`, reqInit).then((r) => r.json()),
    ]);
    assert.equal(createCalls, 1, 'concurrent same sessionKey should create only 1 Qoder session');
    assert.deepEqual(turns, [true, 'done', false, 'done']);
    assert.equal(r1.choices[0].message.content, r2.choices[0].message.content);
  });
});

test('复用会话无法确定游标时，不发送消息或读取历史', async () => {
  for (const result of [null, {}, { data: [] }, { data: [{}] }]) {
    const client = new QoderClient({});
    const methods = [];
    client.requestJson = async (_, options) => {
      methods.push(options.method || 'GET');
      if (!result) throw new Error('offline');
      return result;
    };
    await assert.rejects(client.runTurn({ sessionId: 'old', prompt: 'next' }), /offline|event id/i);
    assert.deepEqual(methods, ['GET']);
  }
});

test('区分工具事件、上游自动重试和终止错误', () => {
  assert.equal(extractQoderError({ event: 'tool.error', data: 'recoverable' }), null);
  for (const type of ['retrying', 'terminal', 'exhausted']) {
    const json = { type: 'session.error', error: { message: 'busy', retry_status: { type } } };
    assert.equal(extractQoderError({ json }), type === 'retrying' ? null : 'busy');
  }
  assert.ok(extractQoderError({ event: 'error', data: '' }));
});

test('全量快照之间夹有 delta 时不重复输出', () => {
  const state = {};
  const full = (text) => extractTextDelta({ event: 'agent.message', json: { text } }, state);
  assert.equal(full('A'), 'A');
  assert.equal(extractTextDelta({ json: { delta: { text: 'B' } } }, state), 'B');
  assert.equal(full('ABC'), 'C');
});

test('空分片不能打断 CRLF', () => {
  const parser = createSseParser();
  const events = ['data: A\r', '', '\ndata: B\n\n'].flatMap(chunk => parser.push(chunk));
  assert.deepEqual(events.map(e => e.data), ['A\nB']);
});

test('缺少 AbortSignal.any 时外部取消与超时均有效', async () => {
  const original = AbortSignal.any;
  const client = new QoderClient({
    baseUrl: 'https://example.invalid', accessToken: 'test', requestTimeoutMs: 20,
    fetchImpl: async (_, { signal }) => ({ ok: true, signal }),
  });
  try {
    AbortSignal.any = undefined;
    const ac = new AbortController();
    const first = await client.request('/', { signal: ac.signal });
    ac.abort();
    assert.equal(first.signal.aborted, true);
    const second = await client.request('/', { signal: new AbortController().signal });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(second.signal.reason?.name, 'TimeoutError');
  } finally {
    AbortSignal.any = original;
  }
});

test('P9: 临时会话跳过冗余 latestEventId 且非阻塞归档（响应前仅 3 次串行上游调用）', async () => {
  const calls = [];
  let archiveResolved = false;
  let releaseArchive;
  const archiveGate = new Promise((r) => { releaseArchive = r; });

  const mockFetch = async (url, init) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}`);
    if (u.pathname.endsWith('/sessions') && init.method === 'POST') {
      return { ok: true, text: async () => JSON.stringify({ id: 'sess_fresh' }) };
    }
    if (u.pathname.endsWith('/events/stream')) {
      const payload = new TextEncoder().encode(
        'event: agent.message.delta\ndata: {"delta":{"text":"fast"}}\n\n' +
        'event: session.status_idle\ndata: {"status":"idle"}\n\n'
      );
      return { ok: true, body: (async function* () { yield payload; })() };
    }
    if (u.pathname.endsWith('/archive')) {
      await archiveGate;
      archiveResolved = true;
      return { ok: true, text: async () => '{}' };
    }
    return { ok: true, text: async () => JSON.stringify({ data: [] }) };
  };

  const client = new QoderClient({
    baseUrl: 'https://api.qoder.com/api/v1/cloud',
    accessToken: 'tok',
    fetchImpl: mockFetch,
  });

  await withServer(makeTestConfig(), { qoderClient: client }, async (baseUrl) => {
    try {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'cc', messages: [{ role: 'user', content: 'hi' }] }),
        signal: AbortSignal.timeout(500),
      });
      const json = await res.json();
      assert.equal(json.choices[0].message.content, 'fast');
      // 响应返回时归档不应阻塞响应
      assert.equal(archiveResolved, false, 'archiveSession should not block response');
      assert.ok(!calls.some((c) => c.startsWith('GET ') && !c.endsWith('/events/stream')), `unexpected GET latestEventId: ${calls}`);
      releaseArchive();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(archiveResolved, true, 'archiveSession should still run in background');
    } finally {
      releaseArchive();
    }
  });
});

test('P10: publicConfig 永不泄露 qoderAccessToken 或 proxyApiKey', () => {
  const rng = createRng(1010);
  for (let i = 0; i < 100; i++) {
    const token = `pat_${randomString(rng, 16, 32, 'abcdefghijklmnopqrstuvwxyz0123456789')}`;
    const apiKey = `key_${randomString(rng, 16, 32, 'abcdefghijklmnopqrstuvwxyz0123456789')}`;
    const cfg = loadConfig({
      QODER_ACCESS_TOKEN: token,
      PROXY_API_KEY: apiKey,
      QODER_AGENT_ID: `agent_${randomString(rng, 12, 20, 'abcdef0123456789')}`,
      QODER_ENVIRONMENT_ID: `env_${randomString(rng, 12, 20, 'abcdef0123456789')}`,
    });
    const serialized = JSON.stringify(publicConfig(cfg));
    assert.equal(serialized.includes(token), false);
    assert.equal(serialized.includes(apiKey), false);
  }
});

test('P11: 下游流式客户端中途断开时，向 QoderClient.runTurn 透传 abort 信号', async () => {
  let aborted = false;
  let notifyAborted;
  const abortedPromise = new Promise((r) => { notifyAborted = r; });

  const hangingQoder = {
    async createSession() { return 'sess_abort'; },
    async runTurn({ onDelta, signal }) {
      onDelta?.('hi');
      await new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          notifyAborted();
          reject(new Error('aborted'));
        });
      });
      return 'hi';
    },
    async archiveSession() {},
  };

  await withServer(makeTestConfig(), { qoderClient: hangingQoder }, async (baseUrl) => {
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'cc', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      signal: ac.signal,
    });
    const reader = res.body.getReader();
    await reader.read(); // 读到首帧后主动断开
    ac.abort();
    await reader.cancel().catch(() => {});
    await Promise.race([abortedPromise, new Promise((r) => setTimeout(r, 500))]);
    assert.equal(aborted, true, 'upstream signal should abort when downstream client disconnects');
  });
});

test('模型名和消息角色不继承 Object.prototype，配置数值不越界', () => {
  for (const id of Object.getOwnPropertyNames(Object.prototype)) {
    const cfg = loadConfig({ QODER_MODEL_ID: id });
    assert.deepEqual(Object.keys(publicConfig(cfg).models), [id]);
    assert.equal(formatMessagesAsPrompt([{ role: id, content: 'ok' }]), 'User: ok');
  }
  for (const n of [65536, 2147483648, 4294967296, Number.MAX_SAFE_INTEGER]) {
    const cfg = loadConfig({ PORT: String(n), QODER_REQUEST_TIMEOUT_MS: String(n) });
    assert.equal(cfg.port, 8320);
    if (n > 2147483647) assert.equal(cfg.requestTimeoutMs, 600000);
  }
});

test('相同外部会话按模型隔离，切换后可回到原会话', async () => {
  const cfg = loadConfig({ QODER_MODEL_MAP: '{"a":{},"b":{},"a:b":{}}' });
  const qoderClient = {
    async createSession(model) { return model.modelId; },
    async runTurn({ sessionId }) { return sessionId; },
  };
  await withServer(cfg, { qoderClient }, async base => {
    for (const model of ['a','b','a:b','a','b']) {
      const res = await fetch(base + '/v1/responses', {
        method: 'POST', body: JSON.stringify({ model, input: 'hi', conversation: 'same' }),
      });
      assert.equal((await res.json()).output_text, model);
    }
  });
});

test('无正文或类型错误的请求不能启动上游会话', async () => {
  let calls = 0;
  await withServer(makeTestConfig(), { qoderClient: { createSession() { calls++; } } }, async base => {
    for (const [path, body] of [
      ['messages', { system: 's', messages: {} }],
      ['messages', { system: 's', messages: [] }],
      ['responses', { instructions: 's', input: [] }],
      ['responses', { input: 'x', stream: 'false' }],
    ['responses', { input: 'x', model: ['cc'] }],
      ['responses', { input: 'x', conversation: {} }],
      ['chat/completions', { messages: [{ content: '  ' }] }],
    ]) {
      const res = await fetch(base + '/v1/' + path, { method: 'POST', body: JSON.stringify(body) });
      assert.equal(res.status, 400, path + JSON.stringify(body));
    }
    assert.equal(calls, 0);
  });
});

test('Qoder 增量和全量按消息 ID 去重，不吞掉不同消息的相同正文', async () => {
  const rng = createRng(187);
  const frames = [];
  let expected = '';
  for (let i = 0; i < 80; i++) {
    const id = 'evt_' + i;
    const text = pick(rng, ['hello', 'hello!', '你好', '🚀']);
    expected += text;
    if (rng() < 0.6) {
      frames.push({ type: 'event_start', event: { type: 'agent.message', id } });
      for (const ch of text) frames.push({ type: 'event_delta', event_id: id, delta: { content: { type: 'text', text: ch } } });
    }
    const full = { type: 'agent.message', id, content: [{ type: 'text', text }] };
    frames.push(full, full);
  }
  frames.push({ type: 'session.status_idle' });
  const wire = frames.map(f => 'event: ' + f.type + '\ndata: ' + JSON.stringify(f) + '\n\n').join('');
  let streamUrl, cursor;
  const client = new QoderClient({ baseUrl: 'http://example.test', accessToken: 'test',
    fetchImpl: async (url, init) => {
      if (init.method === 'POST') return new Response('{"data":[{"id":"evt_user","type":"user.message"}]}');
      streamUrl = new URL(url);
      cursor = init.headers['last-event-id'];
      return new Response(wire);
    },
  });
  let output = '';
  const result = await client.runTurn({ sessionId: 's', prompt: 'x', isNewSession: true, onDelta: d => { output += d; } });
  assert.equal(result, expected);
  assert.equal(output, expected);
  assert.equal(cursor, 'evt_user');
  assert.equal(streamUrl.searchParams.get('event_deltas[]'), 'agent.message');
});

test('未完成的上游流不会返回成功', async () => {
  for (const type of ['session.deleted', 'session.status_running', 'agent.message', 'session.thread_status_idle']) {
    const client = new QoderClient({});
    client.sendUserMessage = async () => ({});
    client.streamEvents = async function* () {
      yield { json: { type: 'agent.message', text: 'partial' } };
      yield { json: { type, status: type.includes('thread') ? 'idle' : undefined } };
    };
    await assert.rejects(client.runTurn({ sessionId: 's', isNewSession: true }), /Qoder/);
  }
});

test('超深嵌套增量不会导致调用栈溢出，控制事件不输出正文', () => {
  let data = { text: 'text' };
  for (let i = 0; i < 15000; i++) data = { child: data };
  assert.equal(extractTextDelta({ event: 'delta', json: data }), 'text');
  for (const event of ['user.message', 'agent.thinking', 'agent.tool_use', 'session.updated']) {
    assert.equal(extractTextDelta({ event, json: { type: event, delta: { text: 'secret' } } }), '');
  }
});

test('无效 Agent 版本在创建前失败，正整数版本按数字发送', async () => {
  const versions = [];
  const client = new QoderClient({ baseUrl: 'http://example.test', accessToken: 'test',
    fetchImpl: async (_, init) => {
      versions.push(JSON.parse(init.body).agent.version);
      return new Response('{"id":"s"}');
    },
  });
  const create = agentVersion => client.createSession({ agentId: 'a', environmentId: 'e', agentVersion });
  for (const v of [0, -1, NaN, 'abc', '1.2', 2 ** 53]) await assert.rejects(create(v), /version/);
  for (const v of [1, '12', undefined]) assert.equal(await create(v), 's');
  assert.deepEqual(versions, [1, 12, undefined]);
});

test('同键排队在创建失败及轮次失败后继续处理，不重复建会话', async () => {
  let creates = 0, runs = 0;
  const qoderClient = {
    async createSession() {
      if (++creates === 1) throw Error('creation failed');
      return 's';
    },
    async runTurn() {
      if (++runs === 1) throw Error('turn failed');
      return 'ok';
    },
  };
  await withServer(makeTestConfig(), { qoderClient }, async base => {
    const replies = await Promise.all(Array.from({ length: 6 }, async () => {
      const res = await fetch(base + '/v1/responses', {
        method: 'POST', body: JSON.stringify({ input: 'hi', conversation: 'one' }),
      });
      await res.text();
      return res.status;
    }));
    assert.deepEqual(replies.sort(), [200, 200, 200, 200, 500, 500]);
    assert.equal(creates, 2);
    assert.equal(runs, 5);
  });
});

test('已完成消息的迟到增量不得污染下一条消息', () => {
  const state = {};
  const next = (id, text) => extractTextDelta({ json: { type: 'event_delta', event_id: id, delta: { text } } }, state);
  const full = (id, text) => extractTextDelta({ json: { type: 'agent.message', id, text } }, state);
  for (let i = 0; i < 50; i++) {
    const a = 'a' + i, b = 'b' + i;
    assert.equal(full(a, 'yes'), 'yes');
    assert.equal(next(b, 'y'), 'y');
    assert.equal(next(a, 'yes'), '');
    assert.equal(full(a, 'yes'), '');
    assert.equal(full(b, 'yes'), 'es');
  }
});

test('每种换行在任意边界及空分片下均保留事件顺序', () => {
  for (const end of ['\n', '\r\n', '\r']) {
    const wire = ['data: a', '', 'data: b', '', ''].join(end);
    for (let i = 0; i <= wire.length; i++) {
      const chunks = [wire.slice(0, i), '', wire.slice(i)];
      const parser = createSseParser();
      const parsed = chunks.flatMap(chunk => parser.push(chunk));
      assert.deepEqual(parsed.map(e => e.data), ['a', 'b']);
      let remainder = '';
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

test('三种协议的鉴权、终帧和正文一致', async () => {
  const cfg = makeTestConfig({ proxyApiKey: 'local' });
  const qoderClient = {
    async createSession() { return 's'; },
    async runTurn({ onDelta }) { onDelta?.('你'); onDelta?.('好'); return '你好'; },
    async archiveSession() {},
  };
  await withServer(cfg, { qoderClient }, async base => {
    for (const route of ['chat/completions', 'responses', 'messages']) {
      const url = base + '/v1/' + route;
      const body = JSON.stringify({ messages: [{ content: 'Hi' }], input: 'Hi', stream: true });
      for (const headers of [{}, { authorization: 'Bearer locax' }, { 'x-api-key': 'wrong' }]) {
        assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 401);
      }
      const headers = route === 'messages' ? { 'x-api-key': 'local' } : { authorization: 'Bearer local' };
      const res = await fetch(url, { method: 'POST', headers, body });
      assert.equal(res.status, 200);
      const events = createSseParser().push(await res.text()).map(e => e.data === '[DONE]' ? e.data : JSON.parse(e.data));
      if (route === 'messages') {
        assert.equal(events.at(-1).type, 'message_stop');
        assert.equal(events.map(e => e.delta?.text).join(''), '你好');
      } else {
        assert.equal(events.pop(), '[DONE]');
        if (route === 'responses') {
          assert.equal(events.at(-2).text, '你好');
          assert.equal(events.at(-1).response.output_text, '你好');
        } else {
          assert.equal(events.map(e => e.choices[0].delta.content).join(''), '你好');
          assert.equal(events.at(-1).choices[0].finish_reason, 'stop');
        }
      }
    }
  });
});

test('请求体限制按 UTF-8 字节判定，边界内可读，超限返回 413', async () => {
  const qoderClient = { async createSession() { return 's'; }, async runTurn() { return 'ok'; }, async archiveSession() {} };
  await withServer(makeTestConfig(), { qoderClient }, async base => {
    const prefix = '{"input":"你';
    const suffix = '"}';
    for (const delta of [-1, 0, 1, 65536]) {
      const body = prefix + 'x'.repeat(2 ** 21 - Buffer.byteLength(prefix + suffix) + delta) + suffix;
      const res = await fetch(base + '/v1/responses', { method: 'POST', body });
      assert.equal(res.status, delta <= 0 ? 200 : 413);
      await res.text();
    }
  });
});

test('SessionStore 与顺序参考模型在随机读写、淘汰和过期后保持一致', () => {
  const rng = createRng(319);
  let now = 0;
  for (const maxEntries of [0, 1, 5, 10]) {
    const store = new SessionStore({ maxEntries, ttlMs: 15, now: () => now });
    let entries = [];
    for (let i = 1; i <= 500; i++) {
      now += Math.floor(rng() * 5);
      const key = String(Math.floor(rng() * 8));
      const old = entries.find(e => e.key === key && now - e.time <= 15);
      entries = entries.filter(e => e.key !== key && now - e.time <= 15);
      const op = pick(rng, ['set', 'get', 'delete']);
      if (op === 'get') assert.equal(store.get(key), old?.id ?? null);
      else store[op](key, i);
      if (op === 'set' || (op === 'get' && old)) entries.push({ key, id: op === 'get' ? old.id : i, time: now });
      if (entries.length > maxEntries) entries.shift();
      assert.ok(store.sessions.size <= maxEntries);
    }
  }
});

test('上游地址不接受内嵌凭证、查询参数或片段，错误响应不回显凭证', async () => {
  for (const url of ['https://user:key@example.org', 'https://example.org?token=secret', 'https://example.org#secret']) {
    assert.throws(() => loadConfig({ QODER_API_BASE_URL: url }), /QODER_API_BASE_URL/);
  }
  for (const status of [200, 401, 500]) {
    const client = new QoderClient({ baseUrl: 'https://example.org', accessToken: 'secret',
      fetchImpl: async () => new Response('Bearer secret', { status }) });
    await assert.rejects(client.requestJson('/'), err => !err.message.includes('secret'));
  }
});
