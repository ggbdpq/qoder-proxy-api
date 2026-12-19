import assert from "node:assert/strict";
import test from "node:test";
import { decode } from "../../src/providers/gateway/codec.ts";
import { fakeRoutes, listen, post } from "../helpers/http.ts";
import { loadConfig } from "../../src/config.ts";
import { createServer } from "../../src/server/server.ts";
import { createProviderRegistry } from "../../src/routing/providerRegistry.ts";

const responses = "/v1/responses";

test("接入 显式路由空目标不能偷偷改为默认模型", async (t) => {
  const { gateway, gw } = await fakeRoutes(t);
  const providerRegistry = createProviderRegistry();
  providerRegistry.register(gateway);
  const server = (model?: unknown) =>
    createServer(
      loadConfig({
        QODER_MODEL_ROUTES: JSON.stringify({ " Qwen3.7-Plus ": { provider: "gateway", model } }),
      }),
      { providerRegistry },
    );
  for (const target of [undefined, "  Qwen3.7-Plus "]) {
    const origin = await listen(t, server(target));
    const res = await post(origin, responses, { model: "Qwen3.7-Plus", input: "q" });
    assert.equal((await res.json()).model, "Qwen3.7-Plus");
    assert.equal(
      JSON.parse(decode(gw.state.chatRequests.at(-1)!.body).toString()).model_config.key,
      "qmodel",
    );
  }
  for (const target of ["  ", "", false, {}, null])
    assert.throws(() => server(target), /QODER_MODEL_ROUTES.*model/);
});
