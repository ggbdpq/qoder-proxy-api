import { once } from "node:events";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/bootstrap.ts";
import { createServer } from "../src/server/server.ts";
import { loadConfig } from "../src/config.ts";
import { createProviderRegistry } from "../src/routing/providerRegistry.ts";
import { createRouteEventBus } from "../src/routing/routeEvents.ts";
import { defaultCapabilities, assertCapability } from "../src/core/capabilities.ts";
import { ProviderError, toProviderError } from "../src/core/errors.ts";

const port = Number(process.argv[2]);
const upstream = Number(process.argv[3]);
if (!Number.isInteger(upstream) || upstream < 1 || upstream > 65535) throw Error("offline port");
const providerId = process.env.QPA_PROVIDER || undefined;
if (providerId !== undefined && providerId !== "cli" && providerId !== "cloudAgents")
  throw Error("unsupported provider");
const app = providerId ? createApp({ providerId }) : undefined;
const config =
  app?.config ??
  loadConfig({
    PROXY_API_KEY: process.env.PROXY_API_KEY,
    QODER_MODEL_ROUTES: process.env.QODER_MODEL_ROUTES,
  });
const providerRegistry = createProviderRegistry();
providerRegistry.register({
  id: "offline",
  kind: "openai-compatible",
  label: "本地模拟",
  capabilities: () => ({
    ...defaultCapabilities(),
    streaming: true,
    cancellation: true,
    usage: "native",
    tools: "native",
    thinking: "native",
  }),
  listModels: async () => [{ id: "echo" }],
  async *stream(request, ctx) {
    assertCapability(await this.capabilities(), request);
    const model = request.model === "default" ? "echo" : request.model;
    if (!/^[a-z]+$/.test(model))
      throw new ProviderError("MODEL_NOT_FOUND", "unknown model: " + model);
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(3000)]);
    try {
      const response = await fetch("http://127.0.0.1:" + upstream + "/" + model, {
        method: "POST",
        signal,
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404)
          throw new ProviderError("MODEL_NOT_FOUND", "unknown model: " + model);
        throw new ProviderError("PROVIDER_UNAVAILABLE", "offline", { status: response.status });
      }
      const body = Readable.from(response.body!);
      body.once("data", () => ctx.onFirstByte?.());
      const lines = createInterface({ input: body, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line) continue;
          const e = JSON.parse(line);
          if (e.type === "error")
            throw new ProviderError("PROVIDER_PROTOCOL_ERROR", "offline failure");
          yield e;
        }
      } finally {
        body.destroy();
      }
    } catch (error) {
      throw toProviderError(signal.aborted ? signal.reason : error, ctx.signal);
    }
  },
});

const instance = randomUUID();
const events = process.argv[4] === "off" ? undefined : createRouteEventBus();
const lifecycle = { active: 0, draining: false };
const server = createServer(config, {
  providerRegistry: app?.registry ?? providerRegistry,
  modelRoutes: app?.modelRoutes,
  defaultProviderId: app?.defaultProviderId ?? "offline",
  events,
  lifecycle,
});
server.prependListener("request", (_req, res) => res.setHeader("x-qpa-instance", instance));
server.listen(port, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw Error("listen");
config.port = address.port;
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const input = createInterface({ input: process.stdin });
function shutdown() {
  if (lifecycle.draining) return;
  lifecycle.draining = true;
  server.close();
  process.stdin.pause();
}
input.on("close", shutdown);
send({ instance, port: config.port, engine: "ts" });
for await (const line of input) {
  if (line === "stop") {
    if (lifecycle.active) {
      send({ busy: true });
      continue;
    }
    shutdown();
    send({ busy: false });
    break;
  }
  const seq = Number(line);
  if (!Number.isSafeInteger(seq) || seq < 0) break;
  if (!send({ instance, ...events?.snapshot(seq) })) await once(process.stdout, "drain");
}
