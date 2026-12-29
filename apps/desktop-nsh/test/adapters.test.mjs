import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createFakeCloud } from "../../gateway/test/helpers/fakeCloud.ts";
import { launch } from "../host.mjs";
import { paths, request, validate } from "../offline.mjs";

const map = { bot: { agentId: "fake-agent", environmentId: "fake-env" } };
async function cloud(t, holdStream = false) {
  const wire = holdStream
    ? 'event: session.status_running\ndata: {"type":"session.status_running"}\n\n'
    : undefined;
  const fake = createFakeCloud({ holdStream, wire }).listen(0, "127.0.0.1");
  await once(fake, "listening");
  t.after(() => fake.close());
  const env = {
    QPA_PROVIDER: "cloudAgents",
    QODER_ACCESS_TOKEN: "mock",
    QODER_MODEL_MAP: JSON.stringify(map),
    QODER_API_BASE_URL: "http://127.0.0.1:" + fake.address().port,
    QODER_SESSION_TTL_MS: "500",
    QODER_MODEL_ROUTES: JSON.stringify({ alias: { provider: "cloudAgents", model: "bot" } }),
  };
  return { fake, env };
}
async function until(f) {
  for (let i = 0; i < 200; i++) {
    if (f()) return;
    await wait(10);
  }
  assert.fail("timeout");
}
if (process.env.QPA_DUAL === "1") {
  for (const engine of ["ts", "go"]) {
    test(engine + " Cloud 三协议六种组合逐次验证终态与实收数", async (t) => {
      const { fake, env } = await cloud(t);
      const c = await launch(engine, 0, 1, { env });
      t.after(() => c.close());
      for (const path of paths)
        for (const stream of [false, true]) {
          const before = fake.state.messages.length;
          const result = await request(c.port, path, stream, "alias");
          validate(result, path, stream, "alias", "Hello, world");
          assert.equal(fake.state.messages.length, before + 1);
        }
      const page = await c.read(0);
      assert.equal(page.counts.ok, 6);
      assert.doesNotMatch(JSON.stringify(page), /PRIVATE_CANARY|Hello, world/);
    });
    test(engine + " Cloud 会话复用、过期、临时归档、重启与拒绝", async (t) => {
      const { fake, env } = await cloud(t);
      const c = await launch(engine, 0, 1, { env });
      t.after(() => c.close());
      const url = "http://127.0.0.1:" + c.port + paths[1];
      const send = async (extra = {}) =>
        fetch(url, {
          method: "POST",
          body: JSON.stringify({ input: "hello", model: "alias", ...extra }),
        });
      for (let i = 0; i < 2; i++) {
        const r = await send({ user: "A", metadata: { session_id: "primary" } });
        assert.equal((await r.json()).output_text, "Hello, world");
      }
      assert.equal(fake.state.sessions.length, 1);
      assert.equal((await send({ reasoning: { effort: "high" } })).status, 400);
      assert.equal((await send({ tools: [{ type: "function", name: "invalid" }] })).status, 400);
      assert.equal(fake.state.messages.length, 2);
      assert.equal((await send()).status, 200);
      await until(() => fake.state.archived.length === 1);
      await wait(550);
      assert.equal((await send({ metadata: { session_id: "primary" } })).status, 200);
      assert.equal(fake.state.sessions.length, 3);
      await c.close();
      const next = await launch(engine, 0, 1, { env });
      t.after(() => next.close());
      const restarted = await fetch("http://127.0.0.1:" + next.port + paths[1], {
        method: "POST",
        body: JSON.stringify({
          input: "hello",
          model: "alias",
          metadata: { session_id: "primary" },
        }),
      });
      assert.equal(restarted.status, 200);
      assert.equal(fake.state.sessions.length, 4);
    });
    test(engine + " Cloud 同会话排队取消不外发，独立会话并行", async (t) => {
      const { fake, env } = await cloud(t, true);
      const c = await launch(engine, 0, 1, { env });
      t.after(() => c.close());
      const start = (user, signal) =>
        fetch("http://127.0.0.1:" + c.port + paths[1], {
          method: "POST",
          signal,
          body: JSON.stringify({ input: "q", stream: true, model: "bot", user }),
        });
      const abort = new AbortController();
      try {
        const first = await start("A", abort.signal);
        await until(() => fake.state.messages.length === 1);
        const queued = new AbortController();
        const waiting = start("A", queued.signal);
        const second = await start("B", abort.signal);
        await until(() => fake.state.messages.length === 2);
        assert.equal((await c.stop()).busy, true);
        queued.abort();
        await assert.rejects(waiting);
        await wait(80);
        await first.body.cancel();
        await second.body.cancel();
        await wait(120);
        assert.equal(fake.state.messages.length, 2);
        assert.equal((await c.read(0)).counts.cancelled, 3);
      } finally {
        abort.abort();
      }
    });
    test(engine + " 假 CLI 六种响应、非零退出、超时、后续请求", async (t) => {
      const env = {
        QPA_PROVIDER: "cli",
        QODER_CLI_NODE: process.execPath,
        QODER_CLI_BIN: fileURLToPath(
          new URL("../../gateway/test/helpers/fakeCli.ts", import.meta.url),
        ),
        QODER_CLI_TIMEOUT_MS: "2000",
        QODER_MODEL_ROUTES: "{}",
      };
      const c = await launch(engine, 0, 1, { env });
      t.after(() => c.close());
      for (const input of ["exit3", "hang"]) {
        const r = await request(c.port, paths[1], false, "auto", "", { input });
        assert.equal(r.status, 500);
        assert.doesNotMatch(JSON.stringify(r), /boom/);
      }
      for (const p of paths)
        for (const stream of [false, true]) {
          const r = await request(c.port, p, stream, "auto");
          validate(r, p, stream, "auto", "Hello, CLI");
        }
    });
  }
}
