import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

// 仅在临时目录用合成窗口验证统计规则，不进入性能报告。
test("配对统计排除缺项、负载不等、零基线和意外失败", () => {
  using temporary = mkdtempDisposableSync(join(tmpdir(), "qpa-report-"));
  const dir = temporary.path;
  const rows = [];
  for (const protocol of ["chat", "responses", "messages"])
    for (let pair = 0; pair < 10; pair++)
      for (const engine of ["ts", "go"])
        rows.push({
          engine,
          pair,
          protocol,
          layer: "observed",
          wire: "sse",
          workload: "demo",
          batch: 1,
          concurrency: 8,
          n: 101,
          valid: 101,
          bytes: 1010,
          windowMs: 30000,
          unexpected: 0,
          throughput: engine === "ts" ? 100 : 120,
          firstTextP95: 0,
        });
  const save = (name, data) => writeFileSync(join(dir, name), data);
  save("environment.json", JSON.stringify({ mode: "run" }));
  save("plan.json", JSON.stringify(rows));
  function calculate() {
    save("windows.jsonl", rows.map((r) => JSON.stringify(r)).join("\n"));
    execFileSync(process.execPath, [join(import.meta.dirname, "../bench/report.mjs"), dir]);
    return JSON.parse(readFileSync(join(dir, "report.json"), "utf8")).equalWeight;
  }
  const [metric, ...rest] = calculate();
  assert.deepEqual(rest, []);
  assert.equal(metric.percent, 20);
  assert.deepEqual(metric.ci95, [20, 20]);
  const row = rows.at(-1);
  row.unexpected = 1;
  assert.deepEqual(calculate(), []);
  row.unexpected = 0;
  row.bytes++;
  assert.deepEqual(calculate(), []);
  rows.pop();
  assert.deepEqual(calculate(), []);
});
