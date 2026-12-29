import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
const file = (name) => join(dir, name);
const lines = (name) =>
  existsSync(file(name))
    ? readFileSync(file(name), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s))
    : [];
const env = JSON.parse(readFileSync(file("environment.json"), "utf8"));
const plan = JSON.parse(readFileSync(file("plan.json"), "utf8"));
const startup = env.mode === "startup";
const windows = lines("windows.jsonl");
const launches = lines("launch.jsonl").map((r) => ({
  ...r,
  engine: r.hybrid && r.engine === "go" ? "go+node" : r.engine,
  health: r.timings.health,
  catalog: r.timings.catalog,
}));
const data = startup ? launches.filter((r) => r.pair >= 0) : windows;
if (!data.length) throw Error("no completed windows");
function save(name, rows) {
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v) =>
    (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "")).replaceAll(
      '"',
      '""',
    );
  writeFileSync(
    file(name),
    [keys.join(","), ...rows.map((r) => keys.map((k) => '"' + cell(r[k]) + '"').join(","))].join(
      "\n",
    ) + "\n",
  );
}
function mean(a) {
  return a.reduce((sum, n) => sum + n, 0) / a.length;
}
function quantile(a, q) {
  return [...a].sort((x, y) => x - y)[Math.ceil(q * a.length) - 1];
}
function bootstrap(deltas) {
  // 固定重采样序列，重算不依赖运行日期。抽取窗口对，不抽同窗请求。
  let seed = 42;
  const values = Array.from({ length: 5000 }, () =>
    mean(
      deltas.map(() => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return deltas[Math.floor((seed / 4294967296) * deltas.length)];
      }),
    ),
  );
  return [quantile(values, 0.025), quantile(values, 0.975)];
}
const key = (r) => [r.layer, r.protocol, r.wire, r.workload, r.concurrency, r.batch].join("/");
const comparisons = [];
const mainPairs = new Map();
for (const [group, rows] of Map.groupBy(data, key)) {
  const pairs = [...Map.groupBy(rows, (r) => r.pair).values()].map((pair) => [
    pair.find((r) => r.engine === "ts"),
    pair.find((r) => r.engine.startsWith("go")),
  ]);
  const eligible = pairs.every(
    ([a, b]) =>
      a &&
      b &&
      a.hybrid === b.hybrid &&
      (startup
        ? a.valid && b.valid
        : (a.workload === "cancel"
            ? a.cancelled && b.cancelled
            : a.valid && b.valid && a.bytes * b.valid === b.bytes * a.valid) &&
          !a.unexpected &&
          !b.unexpected &&
          !a.unsent &&
          !b.unsent &&
          !a.inconsistent &&
          !b.inconsistent),
  );
  const enough =
    eligible &&
    pairs.length >= (startup ? 30 : 10) &&
    (startup ||
      rows.every(
        (r) =>
          r.windowMs >= 30000 &&
          (r.workload === "cancel" ? r.cancelled : r.valid) >= 100 &&
          !r.resourceStop,
      ));
  for (const metric of startup
    ? ["health", "catalog", "firstReady", "singleRequest"]
    : [
        "throughput",
        env.rate ? "firstTextWithWaitP95" : "firstTextP95",
        "cpuPerSuccess",
        env.rate ? "totalWithWaitP95" : "releaseP95",
        "privatePeak",
        "cancelReleaseP95",
      ]) {
    const valid = eligible && pairs.every((p) => p.every((r) => Number.isFinite(r[metric])));
    const zero = valid && pairs.some(([a]) => a[metric] === 0);
    const relative = valid && enough && !zero;
    const differences = valid ? pairs.map(([a, b]) => b[metric] - a[metric]) : [];
    const ratios = relative
      ? pairs.map(([a, b]) => (100 * (b[metric] - a[metric])) / a[metric])
      : [];
    const job = rows[0];
    if (
      relative &&
      !env.rate &&
      !startup &&
      job.layer === "observed" &&
      job.wire === "sse" &&
      job.workload === "demo" &&
      job.concurrency === 8
    ) {
      const name = job.batch + "/" + metric;
      const set = mainPairs.get(name) ?? new Map();
      set.set(job.protocol, ratios);
      mainPairs.set(name, set);
    }
    const describe = (index) => {
      const values = pairs.map((p) => p[index]?.[metric]).filter(Number.isFinite);
      if (!values.length) return null;
      return {
        n: values.length,
        p50: quantile(values, 0.5),
        p95: quantile(values, 0.95),
        max: Math.max(...values),
      };
    };
    comparisons.push({
      group,
      metric,
      pairs: pairs.length,
      ts: describe(0),
      candidate: describe(1),
      evidence: !eligible
        ? "不可比"
        : !valid
          ? "未知"
          : !enough || zero
            ? "样本或基线不足"
            : "仅配对窗口",
      difference: valid ? mean(differences) : null,
      percent: relative ? mean(ratios) : null,
      ci95: relative ? bootstrap(ratios) : null,
    });
  }
}
const equalWeight = [];
for (const [name, set] of mainPairs) {
  if (set.size !== 3) continue;
  const triples = [...set.values()];
  if (!triples.every((v) => v.length === triples[0].length)) continue;
  const ratios = triples[0].map((_, i) => mean(triples.map((v) => v[i])));
  const [batch, metric] = name.split("/");
  const ci95 = bootstrap(ratios);
  const percent = mean(ratios);
  const improves =
    metric === "throughput" ? percent >= 15 && ci95[0] > 0 : percent <= -15 && ci95[1] < 0;
  equalWeight.push({ batch, metric, percent, ci95, improves });
}
save("summary.csv", data);
save("paired.csv", comparisons);
const summary = {
  mode: env.mode,
  planned: plan.filter((j) => j.pair >= 0).length,
  completed: data.length,
  failures: lines("failures.jsonl").length,
  requests: windows.reduce((s, r) => s + r.n, 0),
  calls: windows.reduce((s, r) => s + r.calls, 0),
  expectedErrors: windows.reduce((s, r) => s + r.expected, 0),
  cancelled: windows.reduce((s, r) => s + r.cancelled, 0),
  valid: windows.reduce((s, r) => s + r.valid, 0),
  unexpected: windows.reduce((s, r) => s + r.unexpected, 0),
  mismatches: windows.filter((r) => r.inconsistent).length,
  default: "ts",
  reason: "单次运行不能证明所有兼容性、稳定性和回退门槛",
};
writeFileSync(file("report.json"), JSON.stringify({ summary, comparisons, equalWeight }, null, 2));
const shown = data.slice(0, 60),
  metric = startup ? "firstReady" : env.rate ? "totalWithWaitP95" : "releaseP95";
const max = Math.max(1, ...shown.map((r) => r[metric] || 0));
const bars = shown.map((r, i) => {
  const label = [r.engine, r.protocol, r.wire, r.workload]
    .join("  ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;");
  const v = r[metric],
    w = ((v || 0) * 380) / max;
  return (
    '<g transform="translate(18,' +
    (58 + 27 * i) +
    ')"><text y="13">' +
    label +
    '</text><rect x="315" width="' +
    w +
    '" height="16" fill="' +
    (r.engine === "ts" ? "#2854ba" : "#087b69") +
    '"/><text x="' +
    (325 + w) +
    '" y="13">' +
    (v == null ? "—" : v.toFixed(2)) +
    "</text></g>"
  );
});
writeFileSync(
  file("latency.svg"),
  '<svg xmlns="http://www.w3.org/2000/svg" width="820" height="' +
    (80 + shown.length * 27) +
    '" font-family="Segoe UI,sans-serif" font-size="14" fill="#172238"><rect width="100%" height="100%" fill="white"/><text x="18" y="29" font-weight="bold">' +
    env.mode +
    " · " +
    metric +
    " (ms) · first " +
    shown.length +
    " windows · descriptive only</text>" +
    bars.join("") +
    "</svg>",
);
console.log(JSON.stringify(summary));
