import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

if (process.env.QPA_DUAL === "1" && process.platform === "win32")
  test("观测窗口管道隔离负载进程并按代次刷新", { timeout: 30000 }, async (t) => {
    using temporary = mkdtempDisposableSync(join(tmpdir(), "qpa-bridge-"));
    const dir = temporary.path;
    writeFileSync(
      join(dir, "environment.json"),
      JSON.stringify({
        mode: "test",
        layer: "desktop",
        wire: "sse",
        protocol: "chat",
        concurrency: 1,
        workload: "demo",
        cores: 1,
      }),
    );
    const entry = join(dir, "test.mjs");
    const source = new URL("../bench/screen.mjs", import.meta.url);
    writeFileSync(
      entry,
      "import {display} from " +
        JSON.stringify(source.href) +
        "; display(" +
        JSON.stringify(dir) +
        ", 'pwsh.exe');",
    );
    const proxy = spawn(process.execPath, [entry], {
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    const ended = once(proxy, "close");
    t.after(() => proxy.stdin.end());
    const read = () => proxy.stdin.write('{"action":"read"}\n');
    const timer = setInterval(read, 150);
    const seen = new Map();
    try {
      for await (const line of createInterface({ input: proxy.stdout })) {
        assert.doesNotMatch(line, /PRIVATE_CANARY|你好/);
        const page = JSON.parse(line);
        if (page.quit) break;
        if (page.rows.length) seen.set(page.engine, page.instance);
      }
    } finally {
      clearInterval(timer);
      proxy.stdin.end();
    }
    assert.equal((await ended)[0], 0);
    assert.ok(seen.has("ts") && seen.has("go"));
    assert.notEqual(seen.get("ts"), seen.get("go"));
    const ids = JSON.parse(readFileSync(join(dir, "display-complete.json"), "utf8"));
    assert.equal(ids.host, process.pid);
    assert.equal(ids.controller, proxy.pid);
  });
