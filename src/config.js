import { existsSync, readFileSync } from 'node:fs';

const DEFAULT_CLOUD_BASE_URL = 'https://api.qoder.com/api/v1/cloud';
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

export function loadEnvFile() {
  if (!existsSync('.env')) return;
  if (process.loadEnvFile) return process.loadEnvFile('.env');
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^#]*))/);
    if (m) process.env[m[1]] ??= m[2] ?? m[3] ?? m[4].trim();
  }
}

export function normalizeCloudBaseUrl(value) {
  const raw = String(value ?? '').trim().replace(/\/+$/, '') || DEFAULT_CLOUD_BASE_URL;
  let url;
  try { url = new URL(raw); } catch { throw new Error('Invalid QODER_API_BASE_URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(raw)) {
    throw new Error('QODER_API_BASE_URL must be an HTTP(S) base without credentials, query or fragment');
  }
  if (raw.endsWith('/api/v1/cloud')) return raw;
  return raw.endsWith('/api/v1') ? `${raw}/cloud` : `${raw}/api/v1/cloud`;
}

export function parseBoolean(value, defaultValue = false) {
  if (value == null || value === '') return defaultValue;
  const s = String(value).trim().toLowerCase();
  if (TRUE_VALUES.has(s)) return true;
  if (FALSE_VALUES.has(s)) return false;
  return defaultValue;
}

export function parsePositiveInt(value, defaultValue, max = Number.MAX_SAFE_INTEGER) {
  const s = String(value ?? '').trim();
  if (!/^\d+$/.test(s)) return defaultValue;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 && n <= max ? n : defaultValue;
}

export function parseModelMap(env = process.env) {
  const inline = env.QODER_MODEL_MAP || env.QODER_MODELS_JSON;
  if (inline?.trim()) return normalizeModelMap(JSON.parse(inline));
  const modelId = env.QODER_MODEL_ID || env.QODER_DEFAULT_MODEL || 'qoder-agent-default';
  return normalizeModelMap({
    [modelId]: {
      agentId: env.QODER_AGENT_ID || '',
      environmentId: env.QODER_ENVIRONMENT_ID || '',
      agentVersion: env.QODER_AGENT_VERSION ? Number(env.QODER_AGENT_VERSION) : undefined,
      title: env.QODER_SESSION_TITLE || 'Qoder Proxy API session',
    },
  });
}

export function normalizeModelMap(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('QODER_MODEL_MAP must be a JSON object keyed by client-visible model id');
  }
  const result = Object.create(null);
  for (const [modelId, rawSpec] of Object.entries(input)) {
    const id = String(modelId).trim();
    if (!id) continue;
    const spec = rawSpec && typeof rawSpec === 'object' ? rawSpec : {};
    result[id] = {
      modelId: id,
      agentId: String(spec.agentId || spec.agent_id || '').trim(),
      environmentId: String(spec.environmentId || spec.environment_id || '').trim(),
      agentVersion: spec.agentVersion ?? spec.agent_version,
      title: String(spec.title || `Qoder proxy: ${id}`),
      metadata: spec.metadata && typeof spec.metadata === 'object' ? spec.metadata : {},
    };
  }
  if (Object.keys(result).length === 0) throw new Error('QODER_MODEL_MAP resolved to zero models');
  return result;
}

export function loadConfig(env = process.env) {
  return {
    host: env.HOST || '127.0.0.1',
    port: parsePositiveInt(env.PORT || env.QODER_PROXY_PORT, 8320, 65535),
    proxyApiKey: env.PROXY_API_KEY || env.QODER_PROXY_API_KEY || '',
    qoderAccessToken: env.QODER_ACCESS_TOKEN || env.QODER_PERSONAL_ACCESS_TOKEN || '',
    qoderApiBaseUrl: normalizeCloudBaseUrl(env.QODER_API_BASE_URL),
    requestTimeoutMs: parsePositiveInt(env.QODER_REQUEST_TIMEOUT_MS, 600_000, 2147483647),
    archiveEphemeralSessions: parseBoolean(env.QODER_ARCHIVE_EPHEMERAL, true),
    sessionTtlMs: parsePositiveInt(env.QODER_SESSION_TTL_MS, 7_200_000),
    modelMap: parseModelMap(env),
  };
}

export function publicConfig(config) {
  const redact = (v) => (!v ? '' : v.length <= 10 ? '***' : `${v.slice(0, 6)}...${v.slice(-4)}`);
  const models = Object.create(null);
  for (const [id, spec] of Object.entries(config.modelMap)) {
    models[id] = {
      agentId: redact(spec.agentId),
      environmentId: redact(spec.environmentId),
      agentVersion: spec.agentVersion,
      title: spec.title,
    };
  }
  return {
    host: config.host,
    port: config.port,
    qoderApiBaseUrl: config.qoderApiBaseUrl,
    archiveEphemeralSessions: config.archiveEphemeralSessions,
    sessionTtlMs: config.sessionTtlMs,
    models,
  };
}
