#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { loadEnvFile, loadConfig } from '../src/config.js';
import { QoderClient } from '../src/qoder-client.js';

loadEnvFile();
const config = loadConfig();
const AGENT_NAME = process.env.QODER_SETUP_AGENT_NAME || 'qoder-proxy-agent';
const ENV_NAME = process.env.QODER_SETUP_ENV_NAME || 'default';

async function readToken() {
  if (config.qoderAccessToken) return config.qoderAccessToken.trim();
  if (!process.argv.includes('--stdin-token')) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim().split(/\r?\n/)[0]?.trim() || '';
}

async function getOrCreate(path, name, createBody) {
  const res = await client.requestJson(path);
  const list = Array.isArray(res) ? res : res?.data;
  if (!Array.isArray(list) || list.some(item => !item?.id)) throw new Error('Invalid Qoder list: ' + path);
  const found = list.find((item) => item?.name === name) || list[0];
  if (found?.id) return { id: found.id, name: found.name || name, model: found.model, created: false };
  const created = await client.requestJson(path, { method: 'POST', body: createBody });
  const id = created.id || created?.data?.id;
  if (!id) throw new Error(`missing id in Qoder ${path} response`);
  return { id, name: created.name || name, model: created.model, created: true };
}

const token = await readToken();
const client = new QoderClient({ baseUrl: config.qoderApiBaseUrl, accessToken: token, requestTimeoutMs: config.requestTimeoutMs });

const [environment, agent] = await Promise.all([
  getOrCreate('/environments', ENV_NAME, { name: ENV_NAME }),
  getOrCreate('/agents', AGENT_NAME, {
    name: AGENT_NAME, model: 'ultimate',
    system: 'You are an efficient programming assistant skilled at writing code and troubleshooting issues.',
    tools: [{ type: 'agent_toolset_20260401', enabled_tools: ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch'] }],
  }),
]);

const values = {
  QODER_ACCESS_TOKEN: token, QODER_AGENT_ID: agent.id, QODER_ENVIRONMENT_ID: environment.id,
  PROXY_API_KEY: config.proxyApiKey || 'qpa_' + randomBytes(18).toString('base64url'),
};
const original = existsSync('.env') ? readFileSync('.env', 'utf8') : '';
let content = original;
for (const [key, value] of Object.entries(values)) {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new Error('Invalid ' + key);
  const line = key + '=' + (/^[\w.\/-]+$/.test(value) ? value : JSON.stringify(value));
  const pattern = new RegExp('^[ \t]*(?:export[ \t]+)?' + key + '[ \t]*=.*$', 'gm');
  if (pattern.test(content)) content = content.replace(pattern, () => line);
  else content += (content && !content.endsWith('\n') ? '\n' : '') + line + '\n';
}
if (content !== original) writeFileSync('.env', content, { encoding: 'utf8', mode: 0o600 });

console.log(JSON.stringify({
  ok: true, envFile: '.env',
  environment: { id: environment.id, name: environment.name, created: environment.created },
  agent: { id: agent.id, name: agent.name, model: agent.model, created: agent.created },
}, null, 2));
