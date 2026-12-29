import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { RouteEvent } from "../../../packages/contracts/src/index.ts";
import { fakeUpstream, payload, request, paths, validate } from "../offline.mjs";
import { launch, attach } from "../host.mjs";

const sentinel = "PRIVATE_CANARY";
export async function exercise(t, engine, observe = true) {
  const fake = await fakeUpstream();
  t.after(() => fake.close());
  const child = await launch(engine, 0, fake.port, { observe, key: sentinel });
  t.after(() => child.close());
  const results = [];
  assert.equal((await attach(child.port)).models, null);
  let seq = 0;
  async function events(expected, attempts = 1) {
    if (!observe) return;
    let s;
    for (let n = 0; n < 100; n++) {
      s = await child.read(seq);
      if (s.counts.active === 0 && s.seq > seq) break;
      await wait(10);
    }
    assert.equal(s.gap, false);
    assert.ok(!JSON.stringify(s).includes(sentinel));
    seq = s.seq;
    const events = s.events.map((e) => RouteEvent.parse(e));
    assert.equal(events.filter((e) => e.type === "request.end").length, 1);
    assert.equal(events.at(-1).outcome, expected);
    assert.equal(events.at(-1).reroutes, 0);
    assert.equal(events.filter((e) => e.type === "upstream.attempt").length, attempts);
    assert.equal(new Set(events.map((e) => e.requestId)).size, 1);
    assert.deepEqual((await child.read(seq)).events, []);
    return events;
  }
  const bad = await request(child.port, paths[0], false, sentinel, "bad");
  assert.equal(bad.status, 401);
  const denied = await events("error", 0);
  if (observe) assert.equal(denied.at(-1).member, null);
  assert.equal(fake.calls, 0);
  for (const path of paths)
    for (const stream of [false, true]) {
      for (const model of ["demo", "fail", "cut", "empty", "tools", "length", "early"]) {
        const before = fake.calls;
        const result = await request(child.port, path, stream, model, sentinel);
        validate(result, path, stream, model);
        results.push(result);
        assert.equal(fake.calls, before + 1);
        const success = ["demo", "tools", "length"].includes(model);
        const e = await events(success ? "ok" : "error");
        if (observe) {
          assert.equal(e[0].stream, stream);
          assert.equal(e.at(-1).httpStatus, result.status);
          if (model === "cut") assert.equal(e.at(-1).errorCode, "MISSING_END");
          if (success) {
            assert.equal(
              e.at(-1).stopReason,
              model === "tools" ? "tool_use" : model === "length" ? "length" : "stop",
            );
            assert.deepEqual(
              e.map((r) => r.type),
              [
                "request.start",
                "route.decision",
                "upstream.attempt",
                "upstream.firstByte",
                "upstream.firstText",
                "request.end",
              ],
            );
            assert.deepEqual(e.at(-1).usage, { inputTokens: 7, outputTokens: 3 });
          }
        }
      }
    }
  for (const path of paths)
    for (const stream of [true, false]) {
      const before = fake.calls;
      const controller = new AbortController();
      const pending = fetch("http://127.0.0.1:" + child.port + path, {
        method: "POST",
        headers: { "x-api-key": sentinel },
        body: JSON.stringify(payload(path, stream, "slow")),
        signal: controller.signal,
      }).then((r) => r.text());
      for (let n = 0; n < 100 && !fake.active; n++) await wait(10);
      assert.equal(fake.active, 1);
      assert.equal((await child.stop()).busy, true);
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await events("cancelled");
      for (let n = 0; n < 100 && fake.active; n++) await wait(10);
      assert.equal(fake.active, 0);
      assert.equal(fake.calls, before + 1);
    }
  await child.close();
  await child.close();
  return results;
}

export function normalize(results) {
  return results.map((r) => {
    const id = JSON.stringify(r)
      .match(/"(?:chatcmpl|resp|msg)_[a-z0-9]+"/)?.[0]
      .slice(1, -1);
    return JSON.parse(
      JSON.stringify(r, (k, v) =>
        k === "created" || k === "created_at"
          ? 0
          : typeof v === "string" && id
            ? v.replaceAll(id, "ID")
            : v,
      ),
    );
  });
}
if (process.env.QPA_DUAL === "1")
  test("同输入 TS / Go 逐帧、工具关联、错误与实收计数", async (t) => {
    const reference = normalize(await exercise(t, "ts"));
    const candidate = normalize(await exercise(t, "go"));
    for (const [i, result] of reference.entries())
      assert.deepEqual(candidate[i], result, "case " + i);
  });
test("TS 真实进程，开关观测不改变三协议终态与调用数", async (t) => {
  assert.deepEqual(normalize(await exercise(t, "ts")), normalize(await exercise(t, "ts", false)));
});
test("端口占用时不误认、不关闭已有服务", async (t) => {
  const fake = await fakeUpstream();
  t.after(() => fake.close());
  const c = await launch("ts", 0, fake.port);
  t.after(() => c.close());
  await assert.rejects(launch("ts", c.port, fake.port));
  assert.ok((await attach(c.port)).models.includes("echo"));
  assert.equal(fake.calls, 0);
});
