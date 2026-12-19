import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { GatewayProvider } from "../../src/providers/gateway/index.ts";
import { CliProvider } from "../../src/providers/cli/index.ts";
import { CloudAgentsProvider } from "../../src/providers/cloudAgents/index.ts";
import { CloudAgentsClient, SessionStore } from "../../src/providers/cloudAgents/client.ts";
import { createProviderRegistry } from "../../src/routing/providerRegistry.ts";
import { createServer } from "../../src/server/server.ts";
import { loadConfig } from "../../src/config.ts";
import { createFakeGateway } from "./fakeGateway.ts";
import { createFakeCloud } from "./fakeCloud.ts";

export function sse(text: string) {
  return text
    .split("\n\n")
    .filter((block) => block.trim())
    .map((block) => {
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6))
        .join("\n");
      return data === "[DONE]" ? "[DONE]" : JSON.parse(data);
    });
}

export async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

export function post(origin: string, path: string, body: unknown, signal?: AbortSignal) {
  return fetch(origin + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

export async function fakeRoutes(t: TestContext, sseFixture = "text.sse", cloudWire?: string) {
  const gw = createFakeGateway({ sseFixture });
  const cloud = createFakeCloud({ wire: cloudWire });
  const gatewayBase = await listen(t, gw);
  const cloudBase = await listen(t, cloud);
  const config = loadConfig({
    QODER_API_BASE_URL: cloudBase,
    QODER_MODEL_MAP: JSON.stringify({ bot: { agentId: "fake-agent", environmentId: "fake-env" } }),
    QODER_MODEL_ROUTES: JSON.stringify({
      local: { provider: "cli", model: "ultimate" },
      remote: { provider: "cloudAgents", model: "bot" },
      fast: { provider: "gateway", model: "Qwen3.7-Plus" },
    }),
  });
  const gateway = new GatewayProvider({
    pat: "fake",
    fetchImpl: (url, init) => {
      const target = new URL(String(url));
      return fetch(gatewayBase + target.pathname + target.search, init);
    },
  });
  const cli = new CliProvider({
    cliConfig: {
      bin: fileURLToPath(new URL("./fakeCli.ts", import.meta.url)),
      nodePath: process.execPath,
      timeoutMs: 10000,
      model: "",
      workspace: "",
    },
  });
  const agents = new CloudAgentsProvider({
    client: new CloudAgentsClient({
      baseUrl: config.qoderApiBaseUrl,
      accessToken: "fake",
      requestTimeoutMs: 5000,
    }),
    sessionStore: new SessionStore({ ttlMs: 60000 }),
    modelMap: config.modelMap,
  });
  const providerRegistry = createProviderRegistry();
  for (const p of [gateway, cli, agents]) providerRegistry.register(p);
  const origin = await listen(
    t,
    createServer(config, { providerRegistry, defaultProviderId: "gateway" }),
  );
  return { origin, gw, cloud, gateway, cli, agents };
}
