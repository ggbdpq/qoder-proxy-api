import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { control, project } from "../console.mjs";
import { request, paths } from "../offline.mjs";
import { summary, trend, usage, scoped } from "../metrics.ts";

test("窗口左开右闭，最近秩 P95、在途、失败、取消、未知用量", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    at: 120000 - i * 1000,
    state: "ok",
    stream: true,
    firstByte: 1,
    firstText: 20 - i,
    ms: 100 + i,
    input: 7,
    output: 3,
    provider: "offline",
  }));
  rows.push(
    { at: 60000, state: "ok", stream: false, firstText: 999, ms: 200 },
    { at: 60000, state: "cancelled" },
    { at: 60000, state: "error", ms: 900, firstText: 888 },
    { at: 120000, state: "active" },
  );
  assert.deepEqual(summary(rows), [24, 91.3, 19, 119]);
  assert.deepEqual(summary([]), [0, null, null, null]);
  assert.deepEqual(trend(rows, 120000, 3, 2), [null, null, 19]);
  assert.deepEqual(trend(rows, 120000, 3, 0), [0, 3, 21]);
  assert.equal(scoped(rows, 120000, 1, "offline").length, 20);
  assert.deepEqual(usage(rows), { input: 140, output: 60, total: 200, unknown: 4 });
  assert.equal(usage(rows.slice(-4)).total, null);
});

test("重复事件不重算，筛选导出与冻结快照一致", async (t) => {
  const c = await control();
  t.after(() => c.close());
  const start = await c.act({ action: "start" });
  const page = await c.act({ action: "verify" });
  assert.ok(page.rows.every((r) => r.at <= page.observedAt && page.observedAt <= Date.now()));
  const row = page.rows.find((r) => r.code === "MISSING_END");
  assert.equal(row.provider, "offline");
  const result = await c.act({
    action: "export",
    instance: start.instance,
    ids: [row.id],
    through: page.seq,
  });
  const raw = await readFile(result.notice.replace("已导出至 ", ""), "utf8");
  assert.doesNotMatch(raw, /PRIVATE_CANARY|你好|lookup|authorization/i);
  const data = JSON.parse(raw);
  assert.equal(data.demo, true);
  assert.equal(data.engine, "ts");
  assert.deepEqual([...new Set(data.events.map((e) => e.requestId))], [row.id]);
  const doubled = project(data.events.flatMap((e) => [e, e]));
  assert.deepEqual(doubled, [row]);
  assert.equal(
    project(data.events.concat({ ...data.events.at(-1), seq: page.seq + 1, outcome: "ok" }))[0]
      .state,
    "error",
  );
  const response = await request(start.port, paths[0], true, "slow");
  const active = await c.act({ action: "read" });
  await response.body.cancel();
  const pinned = await c.act({
    action: "export",
    instance: start.instance,
    ids: [active.rows[0].id],
    through: active.seq,
  });
  const saved = JSON.parse(await readFile(pinned.notice.replace("已导出至 ", ""), "utf8"));
  assert.equal(project(saved.events)[0].state, "active");
  assert.match(
    (await c.act({ action: "export", instance: "old", ids: [row.id], through: page.seq })).notice,
    /失败/,
  );
});

test("只读附接不接受测试、切换或停止外部网关", async (t) => {
  const owner = await control(),
    reader = await control();
  t.after(() => owner.close());
  t.after(() => reader.close());
  const { port } = await owner.act({ action: "start" });
  const state = await reader.act({ action: "attach", port });
  assert.equal(state.attached, true);
  assert.deepEqual(state.routes, {});
  for (const action of ["verify", "test", "switch", "stop"])
    await reader.act({ action, engine: "go", model: "demo", protocol: 0, stream: true });
  assert.equal((await owner.act({ action: "read" })).rows.length, 0);
  assert.equal((await request(port, paths[0], false, "demo")).status, 200);
});
