import test from "node:test";
import assert from "node:assert/strict";
import { fakeUpstream, paths, request, validate } from "../offline.mjs";
import { launch } from "../host.mjs";
import { control } from "../console.mjs";
import { setTimeout as delay } from "node:timers/promises";

for (const engine of process.env.QPA_DUAL === "1" ? ["ts", "go"] : ["ts"]) {
  test(engine + " 鉴权、体积限制、目录与非法配置", async (t) => {
    const fake = await fakeUpstream();
    t.after(() => fake.close());
    const key = "PRIVATE_CANARY";
    const env = {
      QODER_MODEL_ROUTES: JSON.stringify({
        missing: { provider: "absent" },
        demo: { provider: "offline", model: "echo" },
      }),
    };
    const child = await launch(engine, 0, fake.port, { key, env });
    t.after(() => child.close());
    const base = "http://127.0.0.1:" + child.port;
    const headers = { authorization: "Bearer " + key };
    for (const path of ["/models", "/v1/models"]) {
      assert.equal((await fetch(base + path)).status, 401);
      const result = await (await fetch(base + path, { headers })).json();
      assert.deepEqual(
        result.data.map((m) => m.id),
        ["echo"],
      );
    }
    assert.ok(!(await (await fetch(base + "/health")).text()).includes(key));
    const post = (body) => fetch(base + paths[0], { method: "POST", body, headers });
    for (const input of ["[", "[]", '{"stream":1}', '{"model":42}', '{"messages":"oops"}']) {
      assert.equal((await post(input)).status, 400);
    }
    assert.equal((await post(" ".repeat(2 * 1024 * 1024 + 1))).status, 413);
    for (const model of ["missing", key]) {
      const r = await request(child.port, paths[0], false, model, key);
      assert.equal(r.status, 400);
      assert.match(r.data.error.details.hint, /QODER_MODEL_ROUTES/);
    }
    assert.equal(fake.calls, 0);
    const empty = await request(child.port, paths[1], false, " ", key);
    assert.equal(empty.data.model, "default");
    for (const model of ["dense", "long"]) {
      const r = await request(child.port, paths[2], true, model, key);
      validate(r, paths[2], true, model);
    }
    assert.equal(fake.calls, 3);
    const log = await child.read(0);
    assert.ok(!JSON.stringify(log).includes(key));
    assert.ok(
      log.events
        .filter((e) => e.type === "request.end" && e.errorCode === "HTTP_400")
        .every((e) => e.member === null),
    );
    assert.equal(
      log.events.filter((e) => e.type === "request.end" && e.outcome === "ok").length,
      3,
    );
    await assert.rejects(
      launch(engine, 0, fake.port, {
        env: { QODER_MODEL_ROUTES: '{"x":{"provider":"offline","model":" "}}' },
      }),
    );
  });
  test(engine + " 不支持的续接和图片输入在外发前拒绝", async (t) => {
    const fake = await fakeUpstream();
    t.after(() => fake.close());
    const child = await launch(engine, 0, fake.port);
    t.after(() => child.close());
    const resume = await request(child.port, paths[1], false, "demo", "", {
      previous_response_id: "resp_test",
    });
    assert.equal(resume.status, 400);
    assert.match(resume.data.error.message, /previous_response_id/);
    const url = "https://x.test/image.png";
    for (const [path, image] of [
      [paths[0], { type: "image_url", image_url: { url } }],
      [paths[1], { type: "input_image", image_url: url }],
      [paths[2], { type: "image", source: { type: "url", url } }],
    ]) {
      const input = [{ role: "user", content: [image] }];
      const result = await request(
        child.port,
        path,
        false,
        "demo",
        "",
        path === paths[1] ? { input } : { messages: input },
      );
      assert.equal(result.status, 400);
      assert.match(result.data.error.message, /vision/);
    }
    assert.equal(fake.calls, 0);
  });
  test(engine + " 托管子进程异常退出后允许手动恢复，不回放", async (t) => {
    let child;
    const c = await control(async (...args) => (child = await launch(...args)));
    t.after(() => c.close());
    const start = await c.act({ action: "start", engine });
    assert.equal(start.engine, engine);
    await request(start.port, paths[0], false, "demo");
    process.kill(child.pid);
    await child.exit;
    const disconnected = await c.act({ action: "read" });
    assert.equal(disconnected.engine, undefined);
    const restored = await c.act({ action: "start", port: start.port, engine });
    assert.equal(restored.port, start.port);
    assert.notEqual(restored.instance, start.instance);
    await delay(20);
    assert.equal((await c.act({ action: "read" })).rows.length, 0);
  });
}
