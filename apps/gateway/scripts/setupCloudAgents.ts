#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

import { normalizeCloudBaseUrl } from "../src/config.ts";
maybeLoadEnv();
const BASE_URL = normalizeCloudBaseUrl(process.env.QODER_API_BASE_URL);
const AGENT_NAME = process.env.QODER_SETUP_AGENT_NAME || "qoder-proxy-agent";
const ENV_NAME = process.env.QODER_SETUP_ENV_NAME || "default";

function maybeLoadEnv() {
  if (!existsSync(".env")) return;
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(".env");
  }
}

async function readToken() {
  const token = process.env.QODER_ACCESS_TOKEN || process.env.QODER_PERSONAL_ACCESS_TOKEN;
  if (token) return token.trim();
  if (!process.argv.includes("--stdin-token")) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim().split(/\r?\n/)[0]?.trim() || "";
}

interface RequestOptions {
  method?: string;
  body?: unknown;
}

// Qoder cloud API 返回体是动态 JSON：顶层或 data 字段里装实体数组。
interface QoderEntity {
  id?: string;
  name?: string;
  model?: string;
}

async function request(token: string, path: string, options: RequestOptions = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    signal: AbortSignal.timeout(600000),
    method: options.method || "GET",
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.body ? { "content-type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) throw new Error(`Qoder HTTP ${res.status}`);
  return res.json();
}

function dataArray(value: unknown): QoderEntity[] {
  const list = Array.isArray(value) ? value : (value as { data?: unknown })?.data;
  if (!Array.isArray(list) || list.some((item) => !item?.id)) throw new Error("Invalid Qoder list");
  return list;
}

async function getOrCreateEnvironment(token: string) {
  const existing = dataArray(await request(token, "/environments"));
  const env = existing.find((item) => item?.name === ENV_NAME) || existing[0];
  if (env?.id) return { id: env.id, name: env.name || ENV_NAME, created: false };
  const created = await request(token, "/environments", {
    method: "POST",
    body: { name: ENV_NAME },
  });
  return { id: created.id || created?.data?.id, name: created.name || ENV_NAME, created: true };
}

async function getOrCreateAgent(token: string) {
  const existing = dataArray(await request(token, "/agents"));
  const agent = existing.find((item) => item?.name === AGENT_NAME) || existing[0];
  if (agent?.id)
    return { id: agent.id, name: agent.name || AGENT_NAME, model: agent.model, created: false };
  const created = await request(token, "/agents", {
    method: "POST",
    body: {
      name: AGENT_NAME,
      model: "ultimate",
      system:
        "You are an efficient programming assistant skilled at writing code and troubleshooting issues.",
      tools: [
        {
          type: "agent_toolset_20260401",
          enabled_tools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch"],
        },
      ],
    },
  });
  return {
    id: created.id || created?.data?.id,
    name: created.name || AGENT_NAME,
    model: created.model,
    created: true,
  };
}

function requireId(label: string, value: unknown) {
  if (!value) throw new Error(`missing ${label} in Qoder response`);
  return value;
}

const token = await readToken();
if (!token) throw new Error("QODER_ACCESS_TOKEN is empty");

const [environment, agent] = await Promise.all([
  getOrCreateEnvironment(token),
  getOrCreateAgent(token),
]);
requireId("environment id", environment.id);
requireId("agent id", agent.id);

const values = {
  QODER_ACCESS_TOKEN: token,
  QODER_AGENT_ID: agent.id,
  QODER_ENVIRONMENT_ID: environment.id,
  PROXY_API_KEY:
    process.env.PROXY_API_KEY ||
    process.env.QODER_PROXY_API_KEY ||
    "qpa_" + randomBytes(18).toString("base64url"),
};
const original = existsSync(".env") ? readFileSync(".env", "utf8") : "";
let content = original;
for (const [key, value] of Object.entries(values)) {
  if (typeof value !== "string" || /[\r\n]/.test(value)) throw new Error("Invalid " + key);
  const line = key + "=" + (/^[\w./-]+$/.test(value) ? value : JSON.stringify(value));
  const pattern = new RegExp("^[ \t]*(?:export[ \t]+)?" + key + "[ \t]*=.*$", "gm");
  if (pattern.test(content)) content = content.replace(pattern, () => line);
  else content += (content && !content.endsWith("\n") ? "\n" : "") + line + "\n";
}
if (content !== original) writeFileSync(".env", content, { encoding: "utf8", mode: 0o600 });

console.log(
  JSON.stringify(
    {
      ok: true,
      envFile: ".env",
      environment: { id: environment.id, name: environment.name, created: environment.created },
      agent: { id: agent.id, name: agent.name, model: agent.model, created: agent.created },
    },
    null,
    2,
  ),
);
