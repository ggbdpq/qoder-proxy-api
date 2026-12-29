import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { join } from "node:path";
import assert from "node:assert/strict";

const [assets, mode] = process.argv.slice(2);
const child = spawn(join(assets, "node.exe"), [join(assets, "apps/desktop-nsh/console.mjs")], {
  windowsHide: true,
  stdio: ["pipe", "pipe", "ignore"],
  cwd: assets,
  env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
});
const finished = once(child, "close");
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const timer = setTimeout(() => child.stdin.end(), 30000);
async function command(action, engine) {
  child.stdin.write(JSON.stringify({ action, engine, port: 0 }) + "\n");
  const { value, done } = await lines.next();
  assert.ok(!done, "未收到托管响应");
  assert.doesNotMatch(value, /PRIVATE_CANARY|你好|lookup/);
  return JSON.parse(value);
}
try {
  const start = await command("start", "ts");
  assert.equal(start.engine, "ts");
  assert.equal(start.go, mode === "dual");
  for (const engine of start.go ? ["ts", "go", "ts"] : ["ts"]) {
    if (engine !== start.engine || (await command("read")).engine !== engine) {
      const next = await command("switch", engine);
      assert.equal(next.port, start.port);
      assert.equal(next.engine, engine);
    }
    let page = await command("verify");
    for (let n = 0; n < 100 && page.counts.active; n++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      page = await command("read");
    }
    assert.deepEqual(page.counts, { ok: 6, error: 2, cancelled: 1, active: 0 });
    assert.equal(page.rows.length, 9);
  }
  assert.ok((await command("quit")).quit);
} finally {
  child.stdin.end();
  clearTimeout(timer);
}
assert.equal((await finished)[0], 0);
console.log("portable " + mode + " IPC and protocol checks passed");
