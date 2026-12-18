// 全局运行配置。Cloud Agents 专属解析见 providers/cloudAgents/config.js。
import { normalizeCloudBaseUrl, parseModelMap } from "./providers/cloudAgents/config.ts";

export {
  normalizeCloudBaseUrl,
  parseModelMap,
  normalizeModelMap,
} from "./providers/cloudAgents/config.ts";

// 模型表条目的最小形状（与 providers/cloudAgents/config.ts normalizeModelMap 的产出对齐）。
export interface ModelMapEntry {
  modelId: string;
  agentId: string;
  environmentId: string;
  agentVersion?: number | string;
  title?: string;
  metadata?: Record<string, unknown>;
}

export type ModelMap = Record<string, ModelMapEntry>;

export function parseBoolean(value: unknown, defaultValue = false): boolean {
  if (value == null || value === "") return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return defaultValue;
}

export function parsePositiveInt(
  value: unknown,
  defaultValue: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = String(value ?? "").trim();
  if (!/^\d+$/.test(raw)) return defaultValue;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed <= max && parsed > 0 ? parsed : defaultValue;
}

export interface AppConfig {
  host: string;
  port: number;
  proxyApiKey: string;
  qoderAccessToken: string;
  qoderApiBaseUrl: string;
  requestTimeoutMs: number;
  archiveEphemeralSessions: boolean;
  sessionTtlMs: number;
  modelRoutes: string;
  modelMap: ModelMap;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const modelMap = parseModelMap(env) as ModelMap;
  return {
    host: env.HOST || "127.0.0.1",
    port: parsePositiveInt(env.PORT || env.QODER_PROXY_PORT, 8320, 65535),
    proxyApiKey: env.PROXY_API_KEY || env.QODER_PROXY_API_KEY || "",
    qoderAccessToken: env.QODER_ACCESS_TOKEN || env.QODER_PERSONAL_ACCESS_TOKEN || "",
    qoderApiBaseUrl: normalizeCloudBaseUrl(env.QODER_API_BASE_URL),
    requestTimeoutMs: parsePositiveInt(env.QODER_REQUEST_TIMEOUT_MS, 10 * 60 * 1000, 2147483647),
    archiveEphemeralSessions: parseBoolean(env.QODER_ARCHIVE_EPHEMERAL, true),
    sessionTtlMs: parsePositiveInt(env.QODER_SESSION_TTL_MS, 2 * 60 * 60 * 1000),
    modelRoutes: env.QODER_MODEL_ROUTES || "",
    modelMap,
  };
}

export function publicConfig(config: AppConfig) {
  return {
    host: config.host,
    port: config.port,
    qoderApiBaseUrl: config.qoderApiBaseUrl,
    archiveEphemeralSessions: config.archiveEphemeralSessions,
    sessionTtlMs: config.sessionTtlMs,
    models: Object.fromEntries(
      Object.entries(config.modelMap).map(([id, spec]) => [
        id,
        {
          agentId: redactMiddle(spec.agentId),
          environmentId: redactMiddle(spec.environmentId),
          agentVersion: spec.agentVersion,
          title: spec.title,
        },
      ]),
    ),
  };
}

function redactMiddle(value: string | undefined): string {
  if (!value) return "";
  if (value.length <= 10) return "***";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}
