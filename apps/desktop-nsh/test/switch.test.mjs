import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { control } from "../console.mjs";
import { launch } from "../host.mjs";
import { request, paths } from "../offline.mjs";
import { readFile } from "node:fs/promises";
import { RouteEvent } from "../../../packages/contracts/src/index.ts";

if (process.env.QPA_DUAL === "1") {
  test("同端口排空保护、往返与实例代次", async (t) => {
    const c = await control();
    t.after(() => c.close());
    const start = await c.act({ action: "start" });
    const n = Number(process.env.QPA_SWITCHES || 6);
    let old = start;
    for (let i = 0; i < n; i++) {
      const engine = i % 2 ? "ts" : "go";
      if (i < 2) {
        const res = await request(old.port, paths[0], true, "slow");
        const blocked = await c.act({ action: "switch", engine });
        assert.equal(blocked.instance, old.instance);
        assert.match(blocked.notice, /尚未结束/);
        await res.body.cancel();
        for (let j = 0; j < 100; j++) {
          await wait(10);
          if ((await c.act({ action: "read" })).counts.active === 0) break;
        }
      }
      const current = await c.act({ action: "switch", engine });
      assert.equal(current.engine, engine, current.notice);
      assert.equal(current.port, start.port);
      assert.notEqual(old.instance, current.instance);
      assert.deepEqual(current.rows, []);
      old = current;
    }
    await c.act({ action: "verify" });
    const s = await c.act({ action: "export" });
    const text = await readFile(s.notice.replace("已导出至 ", ""), "utf8");
    assert.doesNotMatch(text, /PRIVATE_CANARY|你好|查找|lookup|call_0/);
    const e = JSON.parse(text).events.map((event) => RouteEvent.parse(event));
    assert.equal(e.filter((r) => r.type === "request.end").length, 9);
    t.diagnostic("switches=" + n);
  });
  for (const fault of ["missing", "failed", "occupied"]) {
    test("目标异常 " + fault, async (t) => {
      const c = await control(async (engine, port, upstream) => {
        if (engine === "go" && fault === "missing") throw Error("absent");
        if (engine === "go" && port && fault === "failed") throw Error("bind");
        if (engine === "go" && port) {
          const third = createServer().listen(port, "127.0.0.1");
          await once(third, "listening");
          t.after(() => third.close());
        }
        return launch(engine, port, upstream);
      });
      t.after(() => c.close());
      const s = await c.act({ action: "start" });
      const after = await c.act({ action: "switch", engine: "go" });
      if (fault === "occupied") {
        assert.equal(after.engine, undefined);
        assert.match(after.notice, /占用/);
        return;
      }
      assert.equal(after.engine, "ts");
      assert.equal(after.port, s.port);
      assert.equal(after.instance === s.instance, fault === "missing");
      assert.equal((await request(s.port, paths[1], false, "demo")).status, 200);
    });
  }
}
