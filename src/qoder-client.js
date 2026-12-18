import { createSseParser, decodeSseData } from './sse.js';
import { extractQoderError, extractTextDelta, isQoderIdleEvent, isQoderRunningEvent } from './openai.js';

function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (signal.aborted) return signal;
  if (AbortSignal.any) return AbortSignal.any([signal, timeout]);

  const controller = new AbortController();
  for (const source of [signal, timeout]) {
    source.addEventListener('abort', () => controller.abort(source.reason), { signal: controller.signal });
  }
  return controller.signal;
}

export class QoderClient {
  constructor({ baseUrl, accessToken, fetchImpl = globalThis.fetch, requestTimeoutMs = 600_000 }) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.accessToken = accessToken || '';
    this.fetch = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  assertReady() {
    if (!this.baseUrl) throw new Error('QODER_API_BASE_URL is empty');
    if (!this.accessToken) throw new Error('QODER_ACCESS_TOKEN is empty');
    if (typeof this.fetch !== 'function') throw new Error('fetch is not available in this Node runtime');
  }

  async createSession(modelSpec, { title, metadata, signal } = {}) {
    if (!modelSpec?.agentId) throw new Error(`model ${modelSpec?.modelId || ''} is missing agentId`);
    if (!modelSpec?.environmentId) throw new Error(`model ${modelSpec?.modelId || ''} is missing environmentId`);

    const agent = { id: modelSpec.agentId, type: 'agent' };
    if (modelSpec.agentVersion != null && modelSpec.agentVersion !== '') {
      agent.version = Number(modelSpec.agentVersion);
      if (!Number.isSafeInteger(agent.version) || agent.version <= 0) throw new Error('Invalid Qoder agent version');
    }

    const json = await this.requestJson('/sessions', {
      method: 'POST',
      signal,
      body: {
        agent,
        environment_id: modelSpec.environmentId,
        title: title || modelSpec.title || `Qoder proxy: ${modelSpec.modelId}`,
        metadata: { via: 'qoder-proxy-api', model: modelSpec.modelId, ...(modelSpec.metadata || {}), ...(metadata || {}) },
      },
    });
    return json?.id || json?.data?.id || json?.session?.id;
  }

  sendUserMessage(sessionId, text, signal) {
    return this.requestJson(`/sessions/${encodeURIComponent(sessionId)}/events`, {
      method: 'POST',
      body: { events: [{ type: 'user.message', content: [{ type: 'text', text: text || ' ' }] }] },
      signal,
    });
  }

  async archiveSession(sessionId) {
    if (!sessionId) return;
    try { await this.requestJson(`/sessions/${encodeURIComponent(sessionId)}/archive`, { method: 'POST' }); } catch {}
  }

  async latestEventId(sessionId, signal) {
    const json = await this.requestJson(`/sessions/${encodeURIComponent(sessionId)}/events?limit=1&order=desc`, { signal });
    const id = json?.data?.[0]?.id;
    if (typeof id !== 'string' || !id.trim()) throw new Error('Missing latest Qoder event id');
    return id;
  }

  async runTurn({ sessionId, prompt, onDelta, signal, isNewSession = false }) {
    const lastEventId = isNewSession ? '' : await this.latestEventId(sessionId, signal);
    const sent = await this.sendUserMessage(sessionId, prompt, signal);
    const cursor = sent?.data?.[0]?.id || lastEventId;

    let output = '';
    let started = false;
    const state = {};

    for await (const event of this.streamEvents(sessionId, signal, cursor, !!onDelta)) {
      if (event.data === '[DONE]') return output;
      const qoderError = extractQoderError(event);
      if (qoderError) throw new Error(qoderError);
      if (isQoderRunningEvent(event)) { started = true; continue; }

      const delta = extractTextDelta(event, state);
      if (delta) {
        started = true;
        output += delta;
        if (onDelta) onDelta(delta, event);
      }
      if ((started || cursor) && isQoderIdleEvent(event)) return output;
    }
    throw new Error('Qoder stream ended before session.status_idle');
  }

  async *streamEvents(sessionId, signal, lastEventId = '', incremental = false) {
    const headers = { accept: 'text/event-stream' };
    if (lastEventId) headers['last-event-id'] = lastEventId;
    const query = incremental ? '?event_deltas[]=agent.message' : '';
    const response = await this.request(`/sessions/${encodeURIComponent(sessionId)}/events/stream${query}`, { headers, signal });
    const decoder = new TextDecoder();
    const parser = createSseParser();

    for await (const chunk of response.body) {
      for (const raw of parser.push(decoder.decode(chunk, { stream: true }))) yield { ...raw, json: decodeSseData(raw.data) };
    }
    const tail = parser.push(decoder.decode());
    for (const raw of tail.concat(parser.flush())) yield { ...raw, json: decodeSseData(raw.data) };
  }

  async requestJson(path, options = {}) {
    const text = await (await this.request(path, options)).text();
    if (!text) return {};
    try { return JSON.parse(text); } catch { throw new Error('Qoder returned non-JSON response'); }
  }

  async request(path, { method = 'GET', body, headers = {}, signal } = {}) {
    this.assertReady();
    const init = {
      method,
      headers: { authorization: `Bearer ${this.accessToken}`, ...headers },
      signal: requestSignal(signal, this.requestTimeoutMs),
    };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const response = await this.fetch(`${this.baseUrl}${path}`, init);
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`Qoder HTTP ${response.status}`);
    }
    return response;
  }
}

export class SessionStore {
  constructor({ ttlMs = 7_200_000, maxEntries = 1000, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.sessions = new Map();
  }

  get(key) {
    if (!key) return null;
    const entry = this.sessions.get(key);
    if (!entry) return null;
    const ts = this.now();
    if (ts - entry.updatedAt > this.ttlMs) { this.sessions.delete(key); return null; }
    this.sessions.delete(key);
    entry.updatedAt = ts;
    this.sessions.set(key, entry);
    return entry.sessionId;
  }

  set(key, sessionId) {
    if (!key || !sessionId || this.maxEntries <= 0) return;
    const ts = this.now();
    this.sessions.delete(key);
    for (const [k, entry] of this.sessions) {
      if (ts - entry.updatedAt > this.ttlMs) this.sessions.delete(k);
      else break;
    }
    if (this.sessions.size >= this.maxEntries) this.sessions.delete(this.sessions.keys().next().value);
    this.sessions.set(key, { sessionId, updatedAt: ts });
  }

  delete(key) { this.sessions.delete(key); }
}
