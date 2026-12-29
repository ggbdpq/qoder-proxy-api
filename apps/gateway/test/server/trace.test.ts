import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createRouteEventBus, type RouteEvent } from "../../src/routing/routeEvents.ts";

test("续读有界、慢订阅和失败订阅隔离、重复解绑", async () => {
  const bus = createRouteEventBus(2);
  const event: RouteEvent = {
    type: "request.start",
    alias: "",
    groupId: null,
    agent: "",
    protocol: "chat",
    at: 1,
    requestId: "a",
  };
  const seen: number[] = [];
  bus.subscribe(() => {
    throw Error("offline");
  });
  bus.subscribe(async () => new Promise<void>(() => {}));
  const off = bus.subscribe((e) => {
    seen.push(e.seq);
    e.requestId = "tampered";
  });
  bus.emit(event);
  assert.deepEqual(seen, []);
  await setImmediate();
  off();
  off();
  bus.emit(event);
  bus.emit(event);
  await setImmediate();
  assert.deepEqual(seen, [1]);
  assert.deepEqual(
    bus.since(0).map((e) => e.seq),
    [2, 3],
  );
  assert.equal(bus.since(2)[0].requestId, "a");
  assert.equal(bus.snapshot(0).gap, true);
  assert.equal(bus.snapshot(1).gap, false);
  assert.deepEqual(bus.since(3), []);
});
