// 仅为 Go 子进程提供 Canonical 适配。保持一个 Provider 实例以保留会话队列。
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createApp } from "../src/bootstrap.ts";
import type { CanonicalRequest } from "../src/core/request.ts";
import { toProviderError } from "../src/core/errors.ts";

const providerId = process.env.QPA_PROVIDER;
if (providerId !== "cli" && providerId !== "cloudAgents") throw Error("unsupported provider");
const provider = createApp({ providerId }).registry.get(providerId)!;
const active = new Map<string, AbortController>();
async function send(value: unknown) {
  if (!process.stdout.write(JSON.stringify(value) + "\n")) await once(process.stdout, "drain");
}
async function run(id: string, request: CanonicalRequest, conversationId: string) {
  const controller = new AbortController();
  active.set(id, controller);
  try {
    const signal = controller.signal;
    for await (const event of provider.stream(request, { requestId: id, conversationId, signal })) {
      if (event.type === "error") throw event.error;
      await send({ id, event });
      if (event.type === "message.end") break;
    }
  } catch (error) {
    await send({ id, code: toProviderError(error, controller.signal).code });
  } finally {
    active.delete(id);
    await send({ id, done: true });
  }
}
await send({ models: (await provider.listModels()).map((m) => m.id), providerId });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, request, session, cancel } = JSON.parse(line);
  if (cancel) active.get(id)?.abort();
  else void run(id, request, session);
}
for (const controller of active.values()) controller.abort();
await provider.dispose?.();
