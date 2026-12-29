export type Row = {
  id: string;
  at: number;
  protocol: string;
  alias: string;
  provider?: string;
  route?: string;
  model?: string;
  state: string;
  stream?: boolean;
  firstByte?: number;
  firstText?: number;
  ms?: number;
  input?: number;
  output?: number;
  code?: string;
  stopReason?: string;
  httpStatus?: number;
  steps: { type: string; ms: number; code?: string }[];
};

export function scoped(rows: Row[], now: number, minutes: number, provider: string) {
  return rows.filter(
    (r) => r.at <= now && r.at > now - minutes * 60000 && (!provider || r.provider === provider),
  );
}

function p95(values: number[]) {
  return values.length ? values.sort((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1] : null;
}

export function summary(rows: Row[]) {
  const done = rows.filter((r) => r.state !== "active");
  const ok = done.filter((r) => r.state === "ok");
  return [
    rows.length,
    done.length ? Number(((100 * ok.length) / done.length).toFixed(2)) : null,
    p95(ok.flatMap((r) => (r.stream && r.firstText != null ? [r.firstText] : []))),
    p95(ok.flatMap((r) => (r.ms != null ? [r.ms] : []))),
  ];
}

export function trend(rows: Row[], now: number, minutes: number, metric: number) {
  const groups = Array.from({ length: minutes }, (): Row[] => []);
  for (const r of rows) groups[minutes - 1 - Math.floor((now - r.at) / 60000)]?.push(r);
  return groups.map((group) => summary(group)[metric]);
}

export function usage(rows: Row[]) {
  let input = 0,
    output = 0,
    unknown = 0;
  for (const r of rows) {
    if (r.input == null || r.output == null) unknown++;
    else {
      input += r.input;
      output += r.output;
    }
  }
  const known = rows.length > unknown;
  return {
    input: known ? input : null,
    output: known ? output : null,
    total: known ? input + output : null,
    unknown,
  };
}

export const fmt = (n?: number | null) =>
  n == null ? "—" : String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
export const ms = (n?: number | null) =>
  n == null ? "—" : n >= 1000 ? (n / 1000).toFixed(2) + " s" : n + " ms";
export function time(t: number, seconds = true) {
  const d = new Date(t);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .slice(0, seconds ? 3 : 2)
    .map((x) => String(x).padStart(2, "0"))
    .join(":");
}
