import { createInterface } from "node:readline";
import { writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { attach, launch, goExe } from "./host.mjs";
import { fakeUpstream, routes, verify } from "./offline.mjs";

export function project(events) {
  const byId = new Map();
  for (const e of events) {
    if (e.type === "request.start")
      byId.set(e.requestId, {
        id: e.requestId,
        at: e.at,
        protocol: e.protocol.split("/").pop(),
        alias: e.alias,
        steps: [],
        state: "active",
      });
    const row = byId.get(e.requestId);
    if (!row) continue;
    row.steps.push({ type: e.type, ms: e.ms ?? e.at - row.at, code: e.code });
    if (e.type === "route.decision") row.model = e.candidates[0].model;
    if (e.type === "upstream.firstByte") row.firstByte = e.ms;
    if (e.type === "upstream.firstText") row.firstText = e.ms;
    if (e.type === "request.end")
      Object.assign(row, {
        state: e.outcome,
        ms: e.ms,
        code: e.errorCode,
        input: e.usage?.inputTokens,
        output: e.usage?.outputTokens,
      });
  }
  return [...byId.values()].reverse();
}
export async function control(startEngine = launch) {
  let current,
    remote,
    fake,
    notice = "",
    seq = 0,
    events = [],
    gap = false;
  function reset(child) {
    current = child;
    remote = null;
    seq = 0;
    events = [];
    gap = false;
  }
  async function stop() {
    if (current && (await current.stop()).busy) {
      notice = "有请求尚未结束，请等待或由客户端取消后重试";
      return false;
    }
    reset(null);
    if (fake) await fake.close();
    fake = null;
    return true;
  }
  async function read() {
    if (!current) return;
    const page = await current.read(seq);
    if (page.gap) {
      events = [];
      gap = true;
    }
    events = events.concat(page.events).slice(-2048);
    seq = page.seq;
    return page.counts;
  }
  async function act({ action, port = 0, engine = "ts" }) {
    if (action !== "read") notice = "";
    try {
      if (action === "start" && !current) {
        fake ??= await fakeUpstream();
        reset(await startEngine(engine, port, fake.port));
        notice = "已启动本地模拟服务";
      }
      // 预检也可能耗时。先拒绝已知在途请求，释放端口前仍由网关原子复查。
      if (action === "switch" && current && (await read()).active) {
        notice = "有请求尚未结束，请等待或由客户端取消后重试";
      } else if (action === "switch" && current && engine !== current.engine) {
        const previous = current;
        const probe = await startEngine(engine, 0, fake.port);
        await probe.close();
        if ((await current.stop()).busy) {
          notice = "有请求尚未结束，请等待或由客户端取消后重试";
        } else {
          reset(null);
          try {
            reset(await startEngine(engine, previous.port, fake.port));
            notice = "已切换引擎，地址不变";
          } catch {
            try {
              reset(await startEngine(previous.engine, previous.port, fake.port));
              notice = "切换失败，已恢复原引擎和端口";
            } catch {
              notice = "原端口可能被占用，请检查后重新启动 · " + previous.port;
            }
          }
        }
      }
      if (action === "attach" && !current) {
        remote = null;
        remote = await attach(port);
        notice = "只读附接 · 健康响应不能证明模型可用";
      }
      if (action === "verify" && current) {
        await verify(current.port);
        notice = "已验证六种响应，并演示流内失败、截断和取消";
      }
      if (action === "stop" || action === "quit") {
        if ((await stop()) && action === "quit") return { quit: true };
      }
      if (action === "export" && current) {
        await read();
        const file = join(tmpdir(), "qpa-" + randomUUID() + ".json");
        await writeFile(
          file,
          JSON.stringify({ instance: current.instance, gap, events }, null, 2),
          { flag: "wx" },
        );
        notice = "已导出至 " + file;
      }
    } catch {
      notice =
        action === "switch"
          ? "目标预检失败，请检查程序和依赖"
          : action === "start"
            ? "启动失败，请检查端口占用与程序路径"
            : action === "attach"
              ? "探活失败，请检查回环端口"
              : "操作失败，请检查服务状态";
    }
    let counts;
    try {
      counts = await read();
      if (remote && action === "read") remote = await attach(remote.port);
    } catch {
      await current?.close().catch(() => {});
      reset(null);
      notice = "连接已断开，请重新启动或附接";
    }
    const rows = project(events);
    return {
      engine: current?.engine,
      port: current?.port ?? remote?.port,
      instance: current?.instance,
      models: (current ?? remote)?.models,
      attached: !!remote,
      counts,
      rows: rows.slice(0, 200),
      gap,
      notice,
      go: existsSync(goExe),
      routes: current ? routes : {},
    };
  }
  return {
    act,
    async close() {
      await current?.close();
      await fake?.close();
    },
  };
}

export async function serve(session) {
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const s = await session.act(JSON.parse(line));
      if (!process.stdout.write(JSON.stringify(s) + "\n")) await once(process.stdout, "drain");
      if (s.quit) break;
    }
  } finally {
    await session.close();
    process.stdin.pause();
  }
}
if (import.meta.main) await serve(await control());
