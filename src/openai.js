import { randomBytes } from 'node:crypto';

const ROLES = { __proto__: null, developer: 'Developer', system: 'System', assistant: 'Assistant', tool: 'Tool' };
const CONTROL_STRINGS = new Set(['idle', 'running', 'rescheduling', 'terminated']);
const DELTA_KEYS = ['text', 'content', 'output_text', 'delta'];

export function formatMessagesAsPrompt(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const parts = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const text = contentToText(m.content);
    if (text.trim()) parts.push(`${ROLES[String(m.role || 'user').toLowerCase()] || 'User'}: ${text}`);
  }
  return parts.join('\n\n');
}

export function chatCompletionId(prefix = 'chatcmpl') {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

export function openAIModelsResponse(modelMap) {
  const created = Math.floor(Date.now() / 1000);
  return {
    object: 'list',
    data: Object.keys(modelMap).map((id) => ({ id, object: 'model', created, owned_by: 'qoder-proxy-api' })),
  };
}

export function buildChatCompletion({ id, model, text, finishReason = 'stop' }) {
  return {
    id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content: text || '' }, finish_reason: finishReason }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

export function buildResponsesCompletion({ id, model, text, status = 'completed' }) {
  return {
    id, object: 'response', created_at: Math.floor(Date.now() / 1000), status, model,
    output: [{
      id: `msg_${id.replace(/[^a-zA-Z0-9_]/g, '')}`, type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: text || '', annotations: [] }],
    }],
    output_text: text || '',
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
}

export function extractTextDelta(sseEvent, state = {}) {
  const data = sseEvent?.json ?? sseEvent?.data;
  if (data == null || data === '[DONE]') return '';
  const ev = lower(data.type || sseEvent.event);
  if (/^(user\.|session\.|agent\.(thinking|tool_use))/.test(ev)) return '';
  const id = data.event_id || data.id || sseEvent.id;
  if (id && state.completed?.has(id)) return '';
  if (id && id !== state.id) {
    state.id = id;
    state.emitted = '';
  }

  if (typeof data === 'string') {
    if (ev.includes('status') || ev.includes('heartbeat') || CONTROL_STRINGS.has(data.toLowerCase())) return '';
    const text = ev.includes('delta') || ev.includes('message') ? data : '';
    if (text) state.emitted = (state.emitted || '') + text;
    return text;
  }

  const d = data.delta;
  const ed = data.event?.delta;
  const md = data.message?.delta;
  let direct =
    str(d?.content?.text) || str(d?.text) || str(d?.content) || str(d?.output_text) ||
    str(ed?.text) || str(ed?.content) ||
    str(md?.text) || str(md?.content) ||
    str(data.text_delta) || str(data.partial_text) ||
    str(data.content_delta?.text) || str(data.output_text_delta) ||
    extractFromContentArray(d?.content || ed?.content || md?.content);

  if (!direct && (ev.includes('delta') || lower(sseEvent.event).includes('delta'))) direct = findStringByKey(data, DELTA_KEYS);
  if (direct) {
    state.emitted = (state.emitted || '') + direct;
    return direct;
  }

  if (ev.includes('agent.message') || ev.includes('assistant.message') || sseEvent.event === 'agent.message') {
    const full =
      str(data.text) || str(data.content?.text) || str(data.message?.text) ||
      str(data.message?.content?.text) || str(data.event?.text) || str(data.event?.content?.text) ||
      extractFromContentArray(data.content || data.message?.content || data.event?.content);
    if (!full) return '';
    // 与已流式输出的 delta 文本对齐，防止终态全量消息重复输出
    const prev = state.emitted || '';
    if (id) (state.completed ||= new Set()).add(id);
    else {
      if (state.fullTextsSeen?.has(full)) return '';
      (state.fullTextsSeen ||= new Set()).add(full);
    }
    state.emitted = full;
    return full.startsWith(prev) ? full.slice(prev.length) : full;
  }

  return '';
}

export function isQoderIdleEvent({ event, json } = {}) {
  const type = lower(json?.type || event);
  return type === 'session.status_idle' || (!type.startsWith('session.thread_') && lower(json?.status) === 'idle');
}

export function isQoderRunningEvent({ event, json } = {}) {
  const type = lower(json?.type || event);
  const status = lower(json?.status);
  return type === 'session.status_running' || type === 'session.status_rescheduled' ||
    (!type.startsWith('session.thread_') && (status === 'running' || status === 'rescheduling'));
}

export function extractQoderError(sseEvent) {
  const ev = sseEvent?.event;
  const data = sseEvent?.json ?? sseEvent?.data;
  const type = lower(data?.type);
  const name = lower(ev);
  if (name === 'session.deleted' || type === 'session.deleted') return 'Qoder session deleted';
  if (name === 'session.status_terminated' || type === 'session.status_terminated') return 'Qoder session terminated';
  if (name !== 'error' && name !== 'session.error' && type !== 'session.error' && type !== 'error') return null;
  if (data?.error?.retry_status?.type === 'retrying') return null;
  if (typeof data === 'string') return data || 'Qoder error';
  return data?.error?.message || data?.message || JSON.stringify(data) || 'Qoder error';
}

export function contentToText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const out = [];
    for (const part of content) {
      if (typeof part === 'string') { if (part) out.push(part); continue; }
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string' && part.text) out.push(part.text);
      else if (typeof part.content === 'string' && part.content) out.push(part.content);
      else if (part.type === 'image_url') out.push(`[image: ${part.image_url?.url || 'attached'}]`);
      else if (part.type === 'input_image') out.push(`[image: ${part.image_url || part.file_id || 'attached'}]`);
    }
    return out.join('\n');
  }
  return typeof content === 'object' ? (str(content.text) || str(content.content)) : '';
}

const str = (v) => (typeof v === 'string' && v ? v : '');
const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : '');

function extractFromContentArray(value) {
  if (!Array.isArray(value)) return '';
  let out = '';
  for (const p of value) {
    if (typeof p === 'string') out += p;
    else if (p && typeof p === 'object') out += str(p.text) || str(p.output_text) || str(p.content);
  }
  return out;
}

function findStringByKey(value, keys) {
  const stack = [value];
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== 'object') continue;
    for (const key of keys) if (str(item[key])) return item[key];
    const children = Object.values(item);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return '';
}
