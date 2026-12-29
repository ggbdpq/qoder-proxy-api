import { readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { randomInt } from "node:crypto";
import { createFakeCloud } from "../../gateway/test/helpers/fakeCloud.ts";
import { launch } from "../host.mjs";
import { paths, fakeUpstream } from "../offline.mjs";
import { measure } from "./client.mjs";

const [dir, pwsh, host] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(join(dir, "environment.json"), "utf8"));
const desktop = cfg.layer === "desktop";
const ui = desktop ? [Number(host), process.ppid] : [];
if (desktop && (!process.send || !Number.isSafeInteger(ui[0]) || ui[0] <= 0))
  throw Error("desktop host missing");
let interrupted = false;
if (desktop)
  process.on("disconnect", () => {
    interrupted = true;
  });
const { mode } = cfg;
const write = (file, row) => appendFileSync(join(dir, file + ".jsonl"), JSON.stringify(row) + "\n");
const choices = (value, all) => (value === "all" || mode === "full" ? all : [value]);
const byName = { chat: paths[0], responses: paths[1], messages: paths[2] };
const now = () => performance.now();
// 驱动用单调时钟计时，资源采样进程的 UTC 只用于窗口对齐。
const offset = Date.now() - now();
const clock = () => offset + now();
const main = mode === "run" || mode === "full";
const startup = mode === "startup",
  soak = mode === "soak",
  faults = mode === "faults";
const pairs = startup ? 30 : main ? 10 : 1,
  batches = main || startup ? 2 : 1;
const scenarios = faults
  ? ["early", "limit", "empty", "cut", "fail", "timeout", "cancel", "demo"]
  : choices(cfg.workload, [
      "demo",
      "dense",
      "long",
      "tools",
      "queue",
      "parallel",
      "read",
      "cancel",
    ]);
const jobs = [];
for (const layer of choices(cfg.layer, ["bare", "observed"]))
  for (const concurrency of mode === "full" ? [1, 8, 32] : [cfg.concurrency])
    for (const protocol of choices(cfg.protocol, Object.keys(byName)))
      for (const wire of choices(cfg.wire, ["sse", "json"]))
        for (const workload of scenarios) {
          if (["cancel", "read"].includes(workload) && wire !== "sse") continue;
          if (soak && protocol !== "chat") continue;
          const hybrid = ["queue", "parallel"].includes(workload);
          jobs.push({
            layer,
            concurrency,
            protocol,
            path: byName[protocol],
            wire,
            stream: wire === "sse",
            workload,
            hybrid,
          });
        }
if (!jobs.length) throw Error("unsupported combination");
const plan = [];
for (const job of jobs)
  for (let batch = 1; batch <= batches; batch++) {
    if (startup)
      for (let pair = -5; pair < 0; pair++)
        for (const engine of ["ts", "go"]) plan.push({ ...job, batch, pair, engine });
    const order = Array.from({ length: pairs }, (_, i) => (i % 2 ? ["go", "ts"] : ["ts", "go"]));
    for (let n = order.length - 1; n > 0; n--) {
      const i = randomInt(n + 1);
      [order[n], order[i]] = [order[i], order[n]];
    }
    for (const [pair, engines] of order.entries())
      for (const engine of engines) plan.push({ ...job, batch, pair, engine });
  }
writeFileSync(join(dir, "plan.json"), JSON.stringify(plan), { flag: "wx" });
function monitor(child, id) {
  const ids = [child.pid, child.adapterPid, ...ui].filter(Boolean);
  const sampler = spawn(
    pwsh,
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(import.meta.dirname, "sample.ps1"),
      ids.join(","),
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] },
  );
  const samples = [];
  let ceiling = false;
  const exited = once(sampler, "exit");
  const lines = createInterface({ input: sampler.stdout });
  lines.on("line", (line) => {
    const s = JSON.parse(line);
    const total = (k) => s.processes.reduce((sum, p) => sum + p[k], 0);
    const sample = {
      id,
      ...s,
      received: clock(),
      private: total("private"),
      ws: total("ws"),
      cpu: total("cpu"),
      handles: total("handles"),
      threads: total("threads"),
    };
    if (sample.private > 1024 ** 3 || sample.handles > 10000) ceiling = true;
    write("resources", sample);
    samples.push(sample);
  });
  return {
    samples,
    exited,
    get stop() {
      return interrupted || ceiling || sampler.exitCode !== null;
    },
  };
}
function percentile(rows, k, q) {
  const a = rows
    .map((r) => r[k])
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  return a[Math.ceil(a.length * q) - 1] ?? null;
}
async function ready(cond) {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await delay(10);
  }
  throw Error("timeout");
}

async function run(job, id, fake) {
  const { engine, layer, hybrid, workload } = job;
  let upstream = fake,
    cloud;
  const env = {};
  if (hybrid) {
    cloud = createFakeCloud().listen(0, "127.0.0.1");
    await once(cloud, "listening");
    upstream = {
      port: cloud.address().port,
      get calls() {
        return cloud.state.messages.length;
      },
    };
    Object.assign(env, {
      QPA_PROVIDER: "cloudAgents",
      QODER_MODEL_MAP: JSON.stringify({ bot: { agentId: "local", environmentId: "local" } }),
      QODER_ACCESS_TOKEN: "synthetic",
      QODER_MODEL_ROUTES: "{}",
      QODER_API_BASE_URL: "http://127.0.0.1:" + upstream.port,
    });
  }
  const observe = layer !== "bare";
  let child, sampler;
  let seq = 0,
    refreshing,
    refreshes = 0,
    missed = 0;
  async function refresh() {
    const page = await child.read(seq);
    if (page.gap) missed += page.events[0].seq - seq - 1;
    seq = page.seq;
    refreshes++;
    if (process.connected) process.send({ engine, port: child.port, models: child.models, page });
  }
  function onRead() {
    if (!refreshing)
      refreshing = refresh()
        .catch(() => {
          interrupted = true;
        })
        .finally(() => {
          refreshing = undefined;
        });
  }
  try {
    child = await launch(engine, 0, upstream.port, { observe, env });
    if (desktop) {
      await refresh();
      process.on("message", onRead);
    }
    const first = await measure(child.port, { ...job, workload: hybrid ? workload : "demo" }, -1);
    const firstReady = now() - child.timings.start;
    write("launch", {
      ...job,
      id,
      timings: child.timings,
      firstReady,
      singleRequest: first.release,
      valid: first.ok,
      pid: child.pid,
      ui,
      adapter: child.adapterPid,
      port: child.port,
      upstream: upstream.port,
    });
    if (!first.ok) throw Error("first request");
    if (startup) return;
    sampler = monitor(child, id);
    await ready(() => sampler.samples.length >= 4);
    const idleWindow = (main && job.pair === 0) || soak;
    if (idleWindow) await delay(60000);
    const idleSamples = idleWindow ? sampler.samples.slice(4) : [];
    for (let n = 0; n < 5; n++) {
      const warm = await measure(
        child.port,
        { ...job, workload: faults || workload === "cancel" ? "demo" : workload },
        -2 - n,
      );
      write("warm", { id, ...warm });
      if (!warm.ok) throw Error("warmup");
    }
    const initial = observe ? await child.read(0) : null;
    // 避免把预热的 CPU 消耗计入窗口。
    const warmEnd = clock();
    await ready(() => sampler.samples.at(-1).at >= warmEnd);
    const before = upstream.calls,
      aborts = fake.aborts;
    const base = sampler.samples.at(-1);
    const start = now(),
      end = start + (soak ? 7200000 : main ? 30000 : faults ? 1 : 500);
    let index = 0;
    const rows = [];
    const concurrency = soak || faults ? 1 : job.concurrency;
    const scheduled = cfg.rate ? Math.ceil((main ? 30 : 0.5) * cfg.rate) : null;
    async function worker() {
      while (!sampler.stop && (now() < end || (soak && index < 10000))) {
        const i = index++;
        if (scheduled !== null && i >= scheduled) return;
        const due = scheduled === null ? null : start + (i * 1000) / cfg.rate;
        if (due !== null) {
          while (now() < due && !sampler.stop) await delay(Math.max(1, due - now()));
          if (sampler.stop || now() >= end) return;
        }
        const item = soak
          ? {
              ...job,
              path: paths[i % 3],
              stream: true,
              workload: i % 100 === 99 ? "cancel" : "demo",
            }
          : job;
        const row = await measure(child.port, item, i);
        if (due !== null) {
          row.driverWait = row.at - due;
          row.totalWithWait = row.release + row.driverWait;
          if (row.firstText != null) row.firstTextWithWait = row.firstText + row.driverWait;
        }
        if (soak) {
          row.path = item.path;
          row.workload = item.workload;
        }
        if (row.cancelAt != null && concurrency === 1) {
          await ready(() => !fake.active);
          row.cancelRelease = now() - row.at - row.cancelAt;
        }
        row.id = id;
        rows.push(row);
        if (soak) {
          write("requests", row);
          await delay(450);
        }
        if (faults) break;
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    const elapsed = now() - start;
    if (!soak)
      appendFileSync(
        join(dir, "requests.jsonl"),
        rows.map((r) => JSON.stringify(r) + "\n").join(""),
      );
    await ready(() => !fake.active);
    let counts = observe ? await child.read(initial.seq) : null;
    for (let n = 0; counts?.counts.active && n < 100; n++) {
      await delay(10);
      counts = await child.read(initial.seq);
    }
    const settled = counts
      ? ["ok", "error", "cancelled"].map((k) => counts.counts[k] - initial.counts[k])
      : null;
    const valid = rows.filter((r) => r.ok);
    const errors = rows.filter((r) => r.failure);
    const expected = rows.filter((r) => r.expected === "error").length;
    const cancelled = rows.filter((r) => r.expected === "cancelled").length;
    const calls = upstream.calls - before;
    const stop = clock();
    await ready(() => sampler.samples.at(-1).at >= stop);
    const last = sampler.samples.at(-1);
    const cpu = last.cpu - base.cpu;
    const bytes = valid.reduce((n, r) => n + r.bytes, 0);
    const cost = cpu / (valid.length || 1);
    const successful = valid.filter((r) => r.at + r.release <= end);
    const duration = soak || faults ? elapsed : end - start;
    const row = {
      id,
      ...job,
      engine: hybrid && engine === "go" ? "go+node" : engine,
      concurrency,
      n: rows.length,
      valid: valid.length,
      unexpected: errors.length,
      expected,
      cancelled,
      aborted: fake.aborts - aborts,
      refused: rows.filter((r) => r.status === 429 || r.status === 503).length,
      settled,
      calls,
      elapsed,
      windowMs: duration,
      target: cfg.rate || "closed-loop",
      unsent: scheduled === null ? 0 : scheduled - rows.length,
      clockOffsetMs: offset,
      driftMs: Date.now() - clock(),
      idlePrivateP50: percentile(idleSamples, "private", 0.5),
      idleWorkingSetP50: percentile(idleSamples, "ws", 0.5),
      idleHandleP50: percentile(idleSamples, "handles", 0.5),
      idleThreadP50: percentile(idleSamples, "threads", 0.5),
      sentPerSecond: (rows.length * 1000) / duration,
      throughput: (successful.length * 1000) / duration,
      bytes,
      bytesPerSecond: (successful.reduce((s, r) => s + r.bytes, 0) * 1000) / duration,
      cpuMs: cpu,
      cpuPerSuccess: valid.length && !expected && !cancelled && !errors.length ? cost : null,
      cpuFraction: cpu / (last.at - base.at) / cfg.cores,
      privatePeak: Math.max(...sampler.samples.map((s) => s.private)),
      workingSetPeak: Math.max(...sampler.samples.map((s) => s.ws)),
      handlesPeak: Math.max(...sampler.samples.map((s) => s.handles)),
      threadsPeak: Math.max(...sampler.samples.map((s) => s.threads)),
      handlesBefore: base.handles,
      gap: counts?.gap,
      uiRefreshes: desktop ? refreshes : undefined,
      uiMissedEvents: desktop ? missed : undefined,
      resourceStop: sampler.stop,
      sampleCostP95: percentile(sampler.samples, "cost", 0.95),
      clockSkewP95: percentile(
        sampler.samples.map((s) => ({ skew: s.received - s.at })),
        "skew",
        0.95,
      ),
    };
    for (const metric of [
      "headers",
      "firstByte",
      "firstText",
      "firstDelta",
      "terminal",
      "release",
      "driverWait",
      "totalWithWait",
      "firstTextWithWait",
      "cancelRelease",
    ]) {
      const source = metric === "cancelRelease" ? rows : valid;
      for (const q of [0.5, 0.95, 1])
        row[metric + (q === 1 ? "Max" : "P" + Math.round(q * 100))] = percentile(source, metric, q);
    }
    row.inconsistent =
      calls !== rows.length ||
      (observe &&
        JSON.stringify(settled) !== JSON.stringify([valid.length, expected, cancelled])) ||
      cancelled + (workload === "timeout" ? expected : 0) !== row.aborted;
    if (faults) {
      const recovery = await measure(child.port, { ...job, workload: "demo" }, index);
      row.recovery = recovery.ok ? recovery.release : null;
      if (!recovery.ok) row.inconsistent = true;
    }
    await delay(400);
    row.privateAfter = sampler.samples.at(-1).private;
    row.workingSetAfter = sampler.samples.at(-1).ws;
    row.handlesAfter = sampler.samples.at(-1).handles;
    row.threadsAfter = sampler.samples.at(-1).threads;
    write("windows", row);
    if (row.inconsistent || row.unexpected) process.exitCode = 1;
    if (sampler.stop) throw Error("resource ceiling or monitor stopped");
  } finally {
    if (desktop) {
      process.off("message", onRead);
      await refreshing;
    }
    await child?.close();
    await sampler?.exited;
    cloud?.close();
  }
}

const fake = await fakeUpstream();
try {
  const loadStart = now();
  const driverCPU = process.cpuUsage();
  const check = await Promise.all(
    Array.from({ length: Math.min(64, 2 * cfg.concurrency) }, async () => {
      const r = await fetch("http://127.0.0.1:" + fake.port + "/echo", { method: "POST" });
      return (await r.text()).includes("message.end");
    }),
  );
  write("capacity", {
    n: check.length,
    ok: check.every(Boolean),
    ms: now() - loadStart,
    cpu: process.cpuUsage(driverCPU),
  });
  if (!check.every(Boolean)) throw Error("upstream unavailable");
  for (const [id, job] of plan.entries()) {
    if (interrupted) throw Error("display disconnected");
    try {
      await run(job, id, fake);
    } catch (e) {
      write("failures", { id, kind: e.name });
      throw e;
    }
  }
} finally {
  await fake.close();
  if (process.connected) process.disconnect();
}
