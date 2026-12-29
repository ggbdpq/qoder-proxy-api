import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { routes } from "./offline.mjs";

export const goExe = join(import.meta.dirname, "gateway-go.exe");
const ts = join(import.meta.dirname, "../gateway/scripts/desktop.ts");
export const aliases = Object.fromEntries(
  Object.entries(routes).map(([key, model]) => [key, { provider: "offline", model }]),
);
const origin = (port) => "http://127.0.0.1:" + port;
function timed(promise, ms = 6000) {
  let id;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      id = setTimeout(() => reject(Error("timeout")), ms);
    }),
  ]).finally(() => clearTimeout(id));
}
async function probe(port, path, instance) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("port");
  const res = await fetch(origin(port) + path, {
    redirect: "error",
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok || (instance && res.headers.get("x-qpa-instance") !== instance)) {
    await res.body?.cancel();
    throw Error("probe");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > 262144) throw Error("size");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}
export async function attach(port, instance, timings) {
  if ((await probe(port, "/health", instance)).ok !== true) throw Error("unhealthy");
  if (timings) timings.health = performance.now() - timings.start;
  let models = null;
  try {
    const list = await probe(port, "/v1/models", instance);
    if (list.object === "list" && Array.isArray(list.data))
      models = list.data
        .slice(0, 64)
        .map((m) => m.id)
        .filter((s) => typeof s === "string" && /^[\p{L}\p{N}._:/-]{1,80}$/u.test(s));
  } catch {
    /* 目录失败独立显示 */
  }
  return { port, models };
}

export async function launch(
  engine,
  port,
  upstream,
  { observe = true, key = "", binary = goExe, env = {} } = {},
) {
  const args = [String(port), String(upstream), observe ? "on" : "off"];
  const timings = { start: performance.now() };
  const child = spawn(
    engine === "ts" ? process.execPath : binary,
    engine === "ts" ? [ts, ...args] : args,
    {
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        PROXY_API_KEY: key,
        QODER_MODEL_ROUTES: JSON.stringify(aliases),
        ...env,
        QPA_NODE: process.execPath,
        QPA_ADAPTER: join(import.meta.dirname, "../gateway/scripts/adapter.ts"),
      },
    },
  );
  child.stdin.on("error", () => {});
  const exit = once(child, "close").catch(() => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function receive(command) {
    if (command != null) child.stdin.write(command + "\n");
    const { value, done } = await timed(lines.next());
    if (done) throw Error("closed");
    return JSON.parse(value);
  }
  try {
    const hello = await receive();
    if (!hello.instance || hello.engine !== engine || (port && hello.port !== port))
      throw Error("identity");
    const status = await attach(hello.port, hello.instance, timings);
    if (status.models !== null) timings.catalog = performance.now() - timings.start;
    let stopped = false;
    async function stop() {
      if (stopped) return { busy: false };
      const result = await receive("stop");
      if (result.busy === false) {
        stopped = true;
        child.stdin.end();
        await timed(exit);
      }
      return result;
    }
    return {
      ...hello,
      ...status,
      timings,
      pid: child.pid,
      exit,
      stop,
      async read(seq) {
        const page = await receive(seq);
        if (page.instance !== hello.instance) throw Error("stale");
        return page;
      },
      async close() {
        if (!stopped) {
          child.stdin.end();
          await timed(exit, 20000);
          stopped = true;
        }
      },
    };
  } catch (e) {
    child.stdin.end();
    await timed(exit).catch(() => child.kill());
    throw e;
  }
}
