import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { loadConfig, publicConfig } from './config.js';
import {
  buildChatCompletion, buildResponsesCompletion, chatCompletionId,
  contentToText, formatMessagesAsPrompt, openAIModelsResponse,
} from './openai.js';
import { QoderClient, SessionStore } from './qoder-client.js';

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const ROUTES = {
  '/v1/chat/completions': {
    idPrefix: 'chatcmpl',
    emptyError: 'messages must contain at least one text message',
    toPrompt: (body) => formatMessagesAsPrompt(body.messages),
    json: buildChatCompletion,
    stream: (res, id, model) => ({
      start: () => writeSse(res, chatChunk(id, model, { role: 'assistant' }, null)),
      delta: (d) => writeSse(res, chatChunk(id, model, { content: d }, null)),
      end: () => { writeSse(res, chatChunk(id, model, {}, 'stop')); res.end('data: [DONE]\n\n'); },
      error: (err) => { writeSse(res, { error: { message: err.message, type: 'server_error' } }); res.end('data: [DONE]\n\n'); },
    }),
  },
  '/v1/responses': {
    idPrefix: 'resp',
    emptyError: 'input must contain text',
    toPrompt: (body) => responsesInputToPrompt(body.input, body.instructions),
    json: buildResponsesCompletion,
    stream: (res, id, model) => ({
      start: () => writeSse(res, { type: 'response.created', response: { id, object: 'response', status: 'in_progress', model } }),
      delta: (d) => writeSse(res, { type: 'response.output_text.delta', response_id: id, item_id: `msg_${id}`, output_index: 0, content_index: 0, delta: d }),
      end: (text) => {
        writeSse(res, { type: 'response.output_text.done', text, response_id: id, item_id: `msg_${id}`, output_index: 0, content_index: 0 });
        writeSse(res, { type: 'response.completed', response: buildResponsesCompletion({ id, model, text }) });
        res.end('data: [DONE]\n\n');
      },
      error: (err) => { writeSse(res, { type: 'error', error: { message: err.message } }); res.end('data: [DONE]\n\n'); },
    }),
  },
  '/v1/messages': {
    idPrefix: 'msg',
    emptyError: 'messages must contain text',
    toPrompt: ({ system, messages }) => {
      const prompt = formatMessagesAsPrompt(messages);
      const prefix = system && formatMessagesAsPrompt([{ role: 'system', content: system }]);
      return prompt && prefix ? prefix + '\n\n' + prompt : prompt;
    },
    json: ({ id, model, text }) => ({
      id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
    }),
    stream: (res, id, model) => ({
      start: () => {
        writeAnthropicSse(res, {
          type: 'message_start',
          message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
        });
        writeAnthropicSse(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      },
      delta: (d) => writeAnthropicSse(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: d } }),
      end: () => {
        writeAnthropicSse(res, { type: 'content_block_stop', index: 0 });
        writeAnthropicSse(res, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } });
        writeAnthropicSse(res, { type: 'message_stop' });
        res.end();
      },
      error: (err) => { writeAnthropicSse(res, { type: 'error', error: { type: 'api_error', message: err.message } }); res.end(); },
    }),
  },
};

export function createServer(config = loadConfig(), deps = {}) {
  const client = deps.qoderClient || new QoderClient({
    baseUrl: config.qoderApiBaseUrl,
    accessToken: config.qoderAccessToken,
    requestTimeoutMs: config.requestTimeoutMs,
  });
  const sessions = deps.sessionStore || new SessionStore({ ttlMs: config.sessionTtlMs });
  const inFlight = new Map();
  const healthPayload = { ok: true, config: publicConfig(config) };
  const defaultModelId = Object.keys(config.modelMap)[0] || '';
  const keyBuf = config.proxyApiKey ? Buffer.from(config.proxyApiKey) : null;

  return http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    res.setHeader('access-control-allow-headers', 'authorization,content-type,x-qoder-session-id,x-api-key,anthropic-version,anthropic-beta');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    try {
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      if (req.method === 'GET' && pathname === '/health') return writeJson(res, 200, healthPayload);
      if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
        requireApiKey(req, keyBuf);
        return writeJson(res, 200, openAIModelsResponse(config.modelMap));
      }

      const route = req.method === 'POST' && Object.hasOwn(ROUTES, pathname) ? ROUTES[pathname] : null;
      if (!route) return writeOpenAIError(res, 404, `route not found: ${req.method} ${pathname}`, 'not_found_error');

      requireApiKey(req, keyBuf);
      const body = await readJsonBody(req);
      if (body.stream != null && typeof body.stream !== 'boolean') throw new HttpError(400, 'stream must be boolean');
      if (body.model != null && typeof body.model !== 'string') throw new HttpError(400, 'model must be a string');
      const modelId = String(body.model || defaultModelId).trim();
      if (!Object.hasOwn(config.modelMap, modelId)) throw new HttpError(400, `unknown model: ${modelId}`);
      const model = config.modelMap[modelId];
      const prompt = route.toPrompt(body);
      if (!prompt.trim()) throw new HttpError(400, route.emptyError);

      const id = chatCompletionId(route.idPrefix);
      const ctx = { sessionKey: getSessionKey(req, body), res, body, config, client, sessions, inFlight };

      if (body.stream) {
        res.writeHead(200, SSE_HEADERS);
        const hooks = route.stream(res, id, model.modelId);
        hooks.start();
        try {
          hooks.end(await runQoder(ctx, model, prompt, hooks.delta));
        } catch (error) {
          if (!res.writableEnded) hooks.error(error);
        }
        return;
      }

      writeJson(res, 200, route.json({ id, model: model.modelId, text: await runQoder(ctx, model, prompt) }));
    } catch (error) {
      if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
      const status = error instanceof HttpError ? error.status : 500;
      writeOpenAIError(res, status, error.message || 'internal server error', status >= 500 ? 'server_error' : 'invalid_request_error', error.details);
    }
  });
}

async function runQoder({ sessionKey, res, body, config, client, sessions, inFlight }, model, prompt, onDelta) {
  const key = sessionKey && JSON.stringify([model.modelId, sessionKey]);
  const ac = new AbortController();
  const onClose = () => ac.abort();
  res.once('close', onClose);

  async function run() {
    if (res.destroyed) return;
    let sessionId = sessions.get(key);
    const isNewSession = !sessionId;
    if (isNewSession) {
      sessionId = await client.createSession(model, {
        title: body?.metadata?.title || body?.title,
        metadata: { downstream: 'compatible-api', session_key: sessionKey || undefined },
        signal: ac.signal,
      });
      if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Qoder did not return a session id');
      if (sessionKey) sessions.set(key, sessionId);
    }
    try {
      if (ac.signal.aborted) return;
      return await client.runTurn({ sessionId, prompt, onDelta, signal: ac.signal, isNewSession });
    } finally {
      if (!sessionKey && config.archiveEphemeralSessions) void Promise.resolve(client.archiveSession(sessionId)).catch(() => {});
    }
  }

  // 同一会话共用事件流，上一轮结束后才能读取下一轮的游标。
  const previous = inFlight.get(key);
  const turn = previous ? previous.then(run, run) : run();
  if (sessionKey) inFlight.set(key, turn);
  try {
    return await turn;
  } finally {
    res.off('close', onClose);
    if (inFlight.get(key) === turn) inFlight.delete(key);
  }
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks, total).toString('utf8').trim();
  if (!raw) return {};
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { throw new HttpError(400, 'invalid JSON body', { cause: e.message }); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'JSON body must be an object');
  return parsed;
}

function requireApiKey(req, expectedBuf) {
  if (!expectedBuf) return;
  const auth = req.headers.authorization || '';
  const token = auth ? auth.match(/^Bearer +(.+)$/i)?.[1] : req.headers['x-api-key'];
  const actualBuf = Buffer.from(token || '');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new HttpError(401, 'invalid or missing API key');
  }
}

function responsesInputToPrompt(input, instructions = '') {
  const lines = [];
  if (typeof input === 'string') {
    if (input.trim()) lines.push(`User: ${input}`);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') { if (item.trim()) lines.push(`User: ${item}`); continue; }
      if (!item || typeof item !== 'object') continue;
      const text = contentToText(item.content ?? item.text ?? item).trim();
      if (text) {
        const role = String(item.role || 'user');
        lines.push(`${role.slice(0, 1).toUpperCase()}${role.slice(1)}: ${text}`);
      }
    }
  }
  if (!lines.length) return '';
  if (instructions && String(instructions).trim()) lines.unshift(`System: ${instructions}`);
  return lines.join('\n\n');
}

function getSessionKey(req, body) {
  const key = req.headers['x-qoder-session-id'] || body.metadata?.qoder_session_id ||
    body.metadata?.session_id || body.conversation?.id || body.conversation || body.conversation_id || body.user || '';
  if (typeof key !== 'string' && typeof key !== 'number') throw new HttpError(400, 'invalid session key');
  return String(key).trim();
}

function writeJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length });
  res.end(buf);
}

function writeOpenAIError(res, status, message, type = 'invalid_request_error', details) {
  writeJson(res, status, { error: { message, type, param: null, code: null, details } });
}

const chatChunk = (id, model, delta, finish_reason) => ({
  id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
  choices: [{ index: 0, delta, finish_reason }],
});
const writeSse = (res, data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
const writeAnthropicSse = (res, data) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
