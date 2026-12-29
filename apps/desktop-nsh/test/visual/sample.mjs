import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { once } from "node:events";
// 只在验收目录的独立副本中作为标准输入输出服务。保留原始 UI bundle。
const { logs, aliases, nets, models } = JSON.parse(
  readFileSync(new URL("./sample.json", import.meta.url), "utf8"),
);
const rows = logs.map(
  (
    {
      rid: id,
      t: at,
      kind,
      n,
      mode: stream,
      first: firstText,
      total: ms,
      input,
      output,
      code,
      why,
    },
    i,
  ) => ({
    id,
    at,
    protocol: ["completions", "responses", "messages"][kind],
    provider: nets[n],
    alias: aliases[n],
    model: models[n],
    stream,
    firstText,
    ms,
    input,
    output,
    httpStatus: why === "unsupported" ? 400 : code === "cancel" ? undefined : 200,
    state: code === "err" ? "error" : code === "cancel" ? "cancelled" : "ok",
    code:
      why === "truncated"
        ? "MISSING_END"
        : why
          ? "UNSUPPORTED_CAPABILITY"
          : code === "cancel"
            ? "PROVIDER_ABORTED"
            : undefined,
    steps:
      i > 15
        ? []
        : [
            { type: "request.start", ms: 0 },
            { type: "route.decision", ms: 2 },
            why !== "unsupported" && { type: "upstream.attempt", ms: 4 },
            firstText != null && { type: "upstream.firstText", ms: firstText },
            code === "err" && why !== "unsupported" && { type: "upstream.failed", ms: ms - 1 },
            { type: "request.end", ms },
          ].filter(Boolean),
  }),
);
const counts = { active: 0, ok: 0, error: 0, cancelled: 0 };
for (const row of rows) counts[row.state]++;
const snapshot = {
  rows,
  counts,
  observedAt: rows[0].at,
  instance: "sample",
  port: 8320,
  engine: "ts",
  go: true,
  models,
  defaultProvider: nets[0],
  routes: Object.fromEntries(
    aliases.map((name, i) => [name, { provider: nets[i], model: models[i] }]),
  ),
};
const data = JSON.stringify(snapshot) + "\n";
for await (const line of createInterface({ input: process.stdin })) {
  const { action } = JSON.parse(line);
  if (action === "quit") {
    process.stdout.write('{"quit":true}\n');
    break;
  }
  if (action !== "read") throw Error("只读场景不允许调用 " + action);
  if (!process.stdout.write(data)) await once(process.stdout, "drain");
}
