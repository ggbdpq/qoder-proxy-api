import { fork } from "node:child_process";
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { project } from "../console.mjs";
import { aliases } from "../host.mjs";

// NSH 启动此控制器。负载机和模拟上游在独立子进程内，不计入窗口和网关的资源。
export function display(dir, pwsh) {
  const driver = fork(join(import.meta.dirname, "run.mjs"), [dir, pwsh, String(process.ppid)], {
    windowsHide: true,
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const write = (state) => process.stdout.write(JSON.stringify(state) + "\n");
  let instance,
    events = [],
    gap = false;
  driver.on("message", ({ engine, port, models, page }) => {
    if (page.instance !== instance) {
      instance = page.instance;
      events = [];
      gap = false;
    }
    if (page.gap) {
      gap = true;
      events = [];
    }
    events = events.concat(page.events).slice(-2048);
    write({
      instance,
      engine,
      port,
      models,
      counts: page.counts,
      gap,
      routes: aliases,
      defaultProvider: "offline",
      rows: project(events).slice(0, 200),
      notice: "正在测量本机离线负载",
    });
  });
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    if (!driver.connected) return;
    if (JSON.parse(line).action === "quit") driver.disconnect();
    else driver.send("read");
  });
  input.on("close", () => {
    if (driver.connected) driver.disconnect();
  });
  driver.on("exit", (code) => {
    if (code === 0)
      writeFileSync(
        join(dir, "display-complete.json"),
        JSON.stringify({ host: process.ppid, controller: process.pid }),
        { flag: "wx" },
      );
    write({ quit: true });
    input.close();
  });
}
