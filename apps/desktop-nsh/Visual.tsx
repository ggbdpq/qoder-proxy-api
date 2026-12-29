import {
  Canvas,
  Path2D,
  Text,
  View,
  Scroll,
  Clipboard,
  colorScheme,
  computed,
  signal,
  type JSX,
  type ViewStyle,
} from "nsh";
import { Button, Select } from "nsh/base";
import { fmt, ms, time, trend, type Row } from "./metrics";

const dark = {
  bg: "#131418",
  rail: "#101115",
  canvas: "#18191f",
  tint: "#202127",
  ink: "#eeeff4",
  muted: "#abafbd",
  sub: "#959aaa",
  line: "#292b33",
  edge: "#353742",
  hover: "#23252c",
  pick: "#262437",
  bright: "#ada2fa",
  accent: "#c3b9ff",
  plot: "#a696ff",
  green: "#5dd3ab",
  red: "#ff887c",
  redBg: "#402728",
  ctrl: "#e9eaf0",
  inv: "#18191e",
  solid: "#14121e",
  fill: "#53baa2",
  shade: "#02020888",
  soft: "#302c49",
  live: "#15342d",
  logo: "#7261e0",
};
const light = {
  ...dark,
  bg: "#ffffff",
  rail: "#f7f7fb",
  canvas: "#fcfcfe",
  tint: "#f4f5f8",
  ink: "#21232b",
  muted: "#646975",
  sub: "#717681",
  line: "#e6e7ec",
  edge: "#dbdde4",
  hover: "#edeff4",
  pick: "#eae8fa",
  bright: "#6259d5",
  accent: "#594bc5",
  plot: "#8072e5",
  green: "#147956",
  red: "#c04735",
  redBg: "#fff0eb",
  ctrl: "#23252b",
  inv: "#ffffff",
  solid: "#ffffff",
  shade: "#10121d45",
  soft: "#edebff",
  live: "#e8f7f0",
};
export const c = () => (colorScheme() === "dark" ? dark : light);
export const border = () => ({ borderColor: c().edge, borderWidth: 1, borderRadius: 7 });
export const rule = () => ({ borderColor: c().line, borderBottomWidth: 1 });
export const font = "Segoe UI, Microsoft YaHei UI";
const button = "flex-row items-center justify-center focus-visible:ring-2 disabled:opacity-40";
export const hover = "hover:bg-[#edeff4] dark:hover:bg-[#23252c]";
const icons: Record<string, string> = {
  check: "M5 12l4 4L19 6",
  panel: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1M9 4v16",
  down: "m6 9 6 6 6-6",
  next: "m9 6 6 6-6 6",
  back: "m15 6-6 6 6 6",
  arrow: "M4 12h16m-7-7 7 7-7 7",
  close: "M6 6l12 12M18 6 6 18",
  moon: "M21 13A9 9 0 1 1 11 3 7.5 7.5 0 0 0 21 13Z",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  search: "M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 5.5 5.5",
  sliders:
    "M3 6h5m4 0h9M3 12h11m4 0h3M3 18h2m4 0h12M12 6a2 2 0 1 0-4 0 2 2 0 0 0 4 0m6 6a2 2 0 1 0-4 0 2 2 0 0 0 4 0m-9 6a2 2 0 1 0-4 0 2 2 0 0 0 4 0",
  copy: "M9 9h12v12H9zM15 6V3H3v12h3",
  bars: "M4 20V10m5 10V4m6 16v-7m5 7V7",
  pulse: "M2 12h5l3-8 4 16 3-8h5",
  branch:
    "M8 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M8 19a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M21 12a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M5.5 8v8.5M6 7c1 5 4 5 10 5",
  cloud: "M7 18H6a4 4 0 1 1 .6-8A6.5 6.5 0 0 1 19 10a4 4 0 0 1-1 8H7z",
  terminal:
    "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1M7 9l3 3-3 3m6 0h4",
  play: "M7 4v16l13-8z",
  pause: "M8 5v14M16 5v14",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  layers: "M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5",
  server: "M3 4h18v6H3zM3 14h18v6H3zM6 7h1m-1 10h1",
  shield: "M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8.5 12l2.5 2.5 5-5",
};
export function Icon(p: { name: string; size?: number; color?: string }) {
  return (
    <Canvas
      style={{ width: p.size ?? 17, height: p.size ?? 17, flexShrink: 0 }}
      draw={(ctx, { width }) => {
        if (p.name === "logo") {
          ctx.scale(width / 28, width / 28);
          for (const [path, color] of [
            ["M1 13.7 10 2.5h8L9 13.7 18 25H10z", c().plot],
            ["m12 13.7 9-11.2h6l-9 11.2 9 11.3h-6z", c().accent],
            ["m1 13.7 9 11.3h8L9 13.7z", c().logo],
          ]) {
            ctx.fillStyle = color;
            ctx.fill(new Path2D(path));
          }
        } else {
          ctx.scale(width / 24, width / 24);
          ctx.lineWidth = 1.7;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.strokeStyle = p.color ?? c().muted;
          ctx.stroke(new Path2D(icons[p.name] ?? icons.server));
        }
      }}
    />
  );
}
export function T(p: {
  children: JSX.Element;
  size?: number;
  color?: string;
  bold?: boolean;
  mono?: boolean;
  right?: boolean;
  grow?: boolean;
  wrap?: boolean;
  spacing?: number;
  line?: number;
}) {
  return (
    <Text
      style={{
        fontFamily: p.mono ? "Consolas" : font,
        fontSize: p.size ?? 13,
        color: p.color ?? c().ink,
        fontWeight: p.bold ? 600 : 400,
        letterSpacing: p.spacing ?? (p.mono || p.bold ? -0.015 * (p.size ?? 13) : 0),
        lineHeight: p.line,
        numberOfLines: p.wrap ? 0 : 1,
        textAlign: p.right ? "right" : "left",
        flex: p.grow ? 1 : undefined,
      }}
    >
      {p.children}
    </Text>
  );
}
export function Dot(p: { color: string; size?: number }) {
  return (
    <View
      style={{ height: p.size ?? 7, width: p.size ?? 7, borderRadius: 5, backgroundColor: p.color }}
    />
  );
}
export function Action(p: {
  label: string;
  run: () => void;
  icon?: string;
  onlyIcon?: boolean;
  type?: "solid" | "primary" | "plain" | "choice";
  chosen?: boolean;
  disabled?: boolean;
  size?: number;
  width?: number;
  height?: number;
  id?: string;
}) {
  const color = () =>
    p.type === "solid"
      ? c().solid
      : p.type === "primary"
        ? c().inv
        : p.chosen
          ? c().ink
          : p.onlyIcon || p.type === "choice"
            ? c().muted
            : c().ink;
  return (
    <Button
      testID={p.id}
      accessibilityLabel={p.label}
      onPress={() => p.run()}
      disabled={p.disabled}
      class={
        button + " " + (p.type === "solid" || p.type === "primary" ? "hover:opacity-90" : hover)
      }
      style={{
        gap: 7,
        ...(!p.type ? border() : {}),
        borderRadius: p.type === "choice" ? 5 : 8,
        height: p.height ?? (p.onlyIcon ? 31 : 34),
        width: p.onlyIcon ? 31 : p.width,
        paddingHorizontal: p.onlyIcon ? 0 : 10,
        backgroundColor:
          p.type === "solid"
            ? c().bright
            : p.type === "primary"
              ? c().ctrl
              : p.chosen
                ? colorScheme() === "dark"
                  ? c().edge
                  : c().bg
                : undefined,
      }}
    >
      {p.icon && <Icon name={p.icon} size={p.onlyIcon ? 17 : 15} color={color()} />}
      {!p.onlyIcon && (
        <T
          bold={p.chosen || p.type === "solid" || p.type === "primary"}
          size={p.size}
          color={color()}
        >
          {p.label}
        </T>
      )}
    </Button>
  );
}
export function Picker(p: {
  label: string;
  values: Record<string, string>;
  value: string;
  set: (v: string) => void;
  width: number;
}) {
  return (
    <Select
      items={Object.entries(p.values).map(([value, title]) => ({ value, title }))}
      accessibilityLabel={p.label}
      value={p.value}
      onChange={(e) => {
        if (e.value != null) p.set(e.value);
      }}
      popupStyle={{ ...border(), backgroundColor: c().canvas, padding: 4, minWidth: p.width + 20 }}
      itemClass={"px-2 py-2 rounded " + hover}
      itemStyle={{ fontFamily: font, fontSize: 13, color: c().ink }}
      trigger={
        <View
          class={"flex-row items-center " + hover}
          style={{ ...border(), height: 32, width: p.width, paddingLeft: 12, paddingRight: 2 }}
        >
          <T size={12} grow color={c().muted}>
            {p.values[p.value]}
          </T>
          <Icon name="down" size={15} />
        </View>
      }
    />
  );
}
export const names: Record<string, string> = {
  completions: "Chat",
  responses: "Responses",
  messages: "Messages",
};
export const endpoints: Record<string, string> = {
  completions: "/v1/chat/completions",
  responses: "/v1/responses",
  messages: "/v1/messages",
};
export const labels: Record<string, string> = {
  ok: "成功",
  error: "失败",
  cancelled: "已取消",
  active: "进行中",
};
export const engineName = (v?: string) => (v === "ts" ? "TypeScript" : v === "go" ? "Go" : "未知");
export const providerIcon = (v?: string) =>
  v === "Gateway"
    ? "layers"
    : v === "Qoder CLI"
      ? "terminal"
      : v === "Cloud Agents"
        ? "cloud"
        : "server";
export const metricNames = ["请求总数", "成功率", "首段 P95", "总耗时 P95"];
export const units = ["次", "%", "ms", "ms"];

export function Chart(p: {
  rows: Row[];
  minutes: number;
  metric: number;
  now: number;
  height: number;
  compact: boolean;
}) {
  const values = computed(() => trend(p.rows, p.now, p.minutes, p.metric));
  const cursor = signal(-1);
  let plotWidth = 0;
  const label = (i: number) => time(p.now - (p.minutes - 1 - i) * 60000, false);
  const left = () => (p.compact ? 37 : 42);
  return (
    <Canvas
      testID="plot"
      accessibilityLabel={metricNames[p.metric] + "每分钟趋势"}
      style={{ height: p.height + 36, marginRight: -8 }}
      onMouseMove={(e) => {
        if (plotWidth > 0)
          cursor.set(
            Math.round(
              Math.max(0, Math.min(1, (e.position.x - left()) / plotWidth)) * (p.minutes - 1),
            ),
          );
      }}
      onMouseLeave={() => cursor.set(-1)}
      draw={(ctx, { width }) => {
        const palette = c(),
          data = values(),
          height = p.height;
        const high = Math.max(1, ...data.map((n) => n ?? 0)),
          step = high > 400 ? 400 : high > 80 ? 40 : 20;
        const top = p.metric === 1 ? 100 : Math.ceil(high / step) * step;
        plotWidth = width - left() - 8;
        ctx.translate(left(), 10);
        ctx.font = "11px Segoe UI";
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillStyle = palette.sub;
        ctx.lineWidth = 0.8;
        ctx.strokeStyle = palette.edge;
        for (let i = 0; i <= 4; i++) {
          const y = (i * height) / 4;
          ctx.fillText((top * (4 - i)) / 4 + (p.metric === 1 ? "%" : ""), -10, y);
          ctx.setLineDash(i === 4 ? [] : [3, 4]);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(plotWidth, y);
          ctx.stroke();
        }
        for (let i = 0; i < 7; i++) {
          ctx.textAlign = i === 0 ? "left" : i === 6 ? "right" : "center";
          ctx.fillText(
            label(Math.round((i * (data.length - 1)) / 6)),
            i === 0 ? 0 : i === 6 ? plotWidth : 14 + ((plotWidth - 28) * i) / 6,
            height + 17,
          );
        }
        const dx = plotWidth / (data.length - 1);
        const gradient = ctx.createLinearGradient(0, 0, 0, height);
        gradient.addColorStop(0, palette.plot + "45");
        gradient.addColorStop(1, palette.plot + "03");
        ctx.lineWidth = 2.1;
        ctx.strokeStyle = palette.plot;
        // 缺样的分钟断开，单点仍然可见。
        let start = 0,
          prev = 0;
        data.forEach((n, i) => {
          if (n == null) return;
          const x = i * dx,
            y = height * (1 - n / top);
          if (data[i - 1] == null) {
            start = x;
            ctx.beginPath();
            ctx.moveTo(x, y);
          } else ctx.bezierCurveTo(x - dx * 0.6, prev, x - dx * 0.4, y, x, y);
          prev = y;
          if (data[i + 1] == null) {
            ctx.stroke();
            ctx.lineTo(x, height);
            ctx.lineTo(start, height);
            ctx.closePath();
            ctx.fillStyle = gradient;
            ctx.fill();
            if (start === x || i === data.length - 1) {
              ctx.beginPath();
              ctx.arc(x, y, 7.5, 0, Math.PI * 2);
              ctx.fillStyle = "#9486fd29";
              ctx.fill();
              ctx.beginPath();
              ctx.arc(x, y, 3.5, 0, Math.PI * 2);
              ctx.fillStyle = palette.plot;
              ctx.fill();
            }
          }
        });
        const i = cursor();
        if (i < 0 || i >= data.length) return;
        const x = i * dx;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
        const tip =
          label(i) + "   " + fmt(data[i]) + " " + (p.metric === 0 ? "次/分" : units[p.metric]);
        const w = ctx.measureText(tip).width + 24,
          tx = x + w + 8 <= plotWidth ? x + 8 : x - w - 8;
        ctx.fillStyle = palette.tint;
        ctx.beginPath();
        ctx.roundRect(tx, 5, w, 28, 6);
        ctx.fill();
        ctx.fillStyle = palette.ink;
        ctx.textAlign = "left";
        ctx.fillText(tip, tx + 12, 19);
      }}
    />
  );
}

const tone = (state: string) =>
  state === "ok"
    ? c().green
    : state === "error"
      ? c().red
      : state === "active"
        ? c().accent
        : c().sub;
const columns = ["状态 / 时间", "协议", "模型别名", "上游", "首段", "总耗时", "Tokens", ""];
export function Cells(p: { width: number; row?: Row }) {
  const weights = () =>
    p.width <= 760
      ? [0.9, 1.1, 1.5, 0, 0.87, 0.8, 0]
      : p.width <= 1100
        ? [1, 1.08, 1.35, 1.37, 0.82, 0.9, 0]
        : p.width <= 1150
          ? [0.95, 1.05, 1.38, 1.15, 0.88, 0.88, 0.8]
          : [1, 1, 1.3, 1.28, 0.88, 0.88, 0.85];
  const size = () => (p.width > 1150 ? 12.5 : 12);
  function cell(i: number, r: Row) {
    if (i === 0)
      return (
        <View class="flex-row items-center" style={{ gap: 6 }}>
          <Dot color={tone(r.state)} />
          <View>
            {r.state !== "ok" && (
              <T size={size()} color={tone(r.state)}>
                {labels[r.state]}
              </T>
            )}
            <T size={r.state === "ok" ? size() : 10} color={r.state === "ok" ? c().ink : c().sub}>
              {time(r.at)}
            </T>
          </View>
        </View>
      );
    if (i === 3)
      return (
        <View class="flex-row items-center" style={{ gap: 6 }}>
          <Icon name={providerIcon(r.provider)} size={15} color={c().sub} />
          <T grow size={12}>
            {r.provider || "—"}
          </T>
        </View>
      );
    if (i === 7) return <Icon name="next" size={13} color={c().sub} />;
    return (
      <T
        mono={i === 2}
        size={i === 2 ? size() - 0.5 : size()}
        right={i > 3}
        color={i === 2 || i === 5 ? c().ink : c().muted}
      >
        {i === 1
          ? (names[r.protocol] ?? "—")
          : i === 2
            ? r.alias || "—"
            : i === 4
              ? ms(r.stream ? r.firstText : null)
              : i === 5
                ? r.state === "active"
                  ? "…"
                  : ms(r.ms)
                : r.input == null || r.output == null
                  ? "—"
                  : fmt(r.input + r.output)}
      </T>
    );
  }
  return (
    <View
      class="flex-row items-center flex-1"
      style={{ paddingHorizontal: p.width > 1150 ? 10 : 6, gap: p.width > 1150 ? 12 : 8 }}
    >
      {columns.map(
        (name, i) =>
          (i === 7 || weights()[i] > 0) && (
            <View
              style={
                i === 7
                  ? { width: p.width > 1150 ? 16 : p.width > 1100 ? 14 : 12 }
                  : { flexGrow: weights()[i], flexBasis: 0, minWidth: 0 }
              }
            >
              {p.row ? (
                cell(i, p.row)
              ) : (
                <T size={12} line={18} right={i > 3} color={c().sub}>
                  {name}
                </T>
              )}
            </View>
          ),
      )}
    </View>
  );
}

const reasons: Record<string, string> = {
  MISSING_END: "流式响应未正常结束",
  PROVIDER_ABORTED: "客户端已断开或取消",
  PROVIDER_TIMEOUT: "等待上游超时",
  PROVIDER_PROTOCOL_ERROR: "上游返回错误或无效事件",
  PROVIDER_UNAVAILABLE: "上游不可用，请检查连接",
  MODEL_NOT_FOUND: "请核对别名、目标和上游",
  UNSUPPORTED_CAPABILITY: "所选上游不支持此能力",
  HTTP_400: "请求格式有误",
  HTTP_401: "本地鉴权失败",
  HTTP_413: "请求体超过 2 MiB",
};
export function KV(p: { label: string; value: string }) {
  return (
    <View
      role="group"
      testID={"kv-" + p.label}
      class="flex-row items-center"
      style={{ ...rule(), minHeight: 43.14, gap: 12, paddingVertical: 6 }}
    >
      <T color={c().muted}>{p.label}</T>
      <T grow right wrap>
        {p.value}
      </T>
    </View>
  );
}
function segments(r: Row): [string, number, number][] {
  if (r.ms == null) return [];
  const attempt = r.steps.find((e) => e.type === "upstream.attempt");
  const first = r.stream ? r.firstText : undefined;
  const start = Math.min(Math.max(0, attempt?.ms ?? r.ms), first ?? r.ms, r.ms);
  const parts: [string, number, number][] = [["路由校验", 0, start]];
  if (first != null)
    parts.push(["等待首段", start, first - start], ["流式传输", first, r.ms - first]);
  else if (attempt) parts.push(["等待上游", start, r.ms - start]);
  return parts;
}
export function Detail(p: { row: Row; engine?: string; test: () => void; close: () => void }) {
  const copied = signal(false);
  const r = () => p.row;
  const attempts = () => r().steps.filter((x) => x.type === "upstream.attempt").length;
  return (
    <Scroll class="flex-1">
      <View selectable style={{ padding: 21 }}>
        <View class="flex-row items-center" style={{ height: 21, gap: 7 }}>
          <Dot size={6} color={tone(r().state)} />
          <T grow color={tone(r().state)}>
            {labels[r().state]}
          </T>
          <T color={c().muted} size={12}>
            {time(r().at) + " · " + engineName(p.engine)}
          </T>
        </View>
        <View class="justify-center" style={{ height: 44 }}>
          <T mono bold size={14}>
            {"POST " + (endpoints[r().protocol] ?? "—")}
          </T>
        </View>
        <View class="flex-row items-center" style={{ height: 34, gap: 8 }}>
          <T mono size={12} color={c().muted}>
            {r().id}
          </T>
          <Action
            type="plain"
            onlyIcon
            label="复制请求编号"
            icon="copy"
            run={() =>
              void Clipboard.writeText(r().id).then(
                (result) => copied.set(result === "written"),
                () => copied.set(false),
              )
            }
          />
          <T grow right size={12} color={c().muted}>
            {copied() ? "已复制" : r().httpStatus ? "HTTP " + r().httpStatus : names[r().protocol]}
          </T>
        </View>
        {r().code && (
          <View
            role="alert"
            testID="issue"
            style={{
              marginVertical: 17,
              paddingHorizontal: 14,
              paddingVertical: 13,
              borderRadius: 10,
              backgroundColor: c().redBg,
            }}
          >
            <T bold line={21} color={c().red}>
              {reasons[r().code!] ?? "请求失败"}
            </T>
            <T line={22} color={c().red}>
              {r().code}
            </T>
            <View style={{ marginTop: 7 }}>
              <T line={21} wrap color={c().red}>
                {r().code === "MISSING_END"
                  ? "检查上游结束事件和连接超时设置。"
                  : "未切换上游，未自动重试。"}
              </T>
            </View>
          </View>
        )}
        <KV
          label="模型路由"
          value={
            (r().alias || "—") +
            " → " +
            (r().model || "—") +
            (r().route === "default" ? "（默认直通，名称已隐藏）" : "")
          }
        />
        <KV label="上游服务" value={r().provider || "—"} />
        <KV label="返回模式" value={r().stream == null ? "—" : r().stream ? "SSE 流式" : "JSON"} />
        <KV label="上游尝试" value={attempts() + " 次，未换路"} />
        <KV
          label="输入 / 输出"
          value={
            r().input == null && r().output == null
              ? "未知"
              : fmt(r().input) + " / " + fmt(r().output) + " tokens"
          }
        />
        {r().state === "ok" && <KV label="结束原因" value={r().stopReason ?? "—"} />}
        <View style={{ marginTop: 23, marginBottom: 7 }}>
          <T bold size={14} line={22}>
            {"耗时分解 · " + (r().state === "active" ? "进行中" : ms(r().ms))}
          </T>
        </View>
        {segments(r()).map(([label, start, duration], i) => (
          <View
            role="group"
            testID={"water" + i}
            class="flex-row items-center"
            style={{ height: 34.6, gap: 8 }}
          >
            <View style={{ width: 68 }}>
              <T size={12} color={c().muted}>
                {label}
              </T>
            </View>
            <View
              class="flex-1 overflow-hidden"
              style={{ backgroundColor: c().tint, borderRadius: 3, height: 8 }}
            >
              <View
                style={{
                  height: 8,
                  borderRadius: 3,
                  backgroundColor: c().plot,
                  marginLeft: ((100 * start) / (r().ms || 1) + "%") as ViewStyle["marginLeft"],
                  width: ((100 * duration) / (r().ms || 1) + "%") as ViewStyle["width"],
                }}
              />
            </View>
            <View style={{ width: 73 }}>
              <T size={12} mono right>
                {ms(duration)}
              </T>
            </View>
          </View>
        ))}
        <View style={{ marginTop: 23, marginBottom: 12 }}>
          <T bold size={14} line={22}>
            执行轨迹
          </T>
        </View>
        <View role="list" testID="events">
          {r().steps.map((step, i) => (
            <View class="flex-row items-center" style={{ height: 40.1, gap: 10 }}>
              {i + 1 < r().steps.length && (
                <View
                  style={{
                    position: "absolute",
                    top: 25,
                    left: 3,
                    width: 1,
                    height: 23,
                    backgroundColor: c().edge,
                  }}
                />
              )}
              <Dot color={step.type === "upstream.failed" ? c().red : c().accent} />
              <T grow mono size={12}>
                {step.type === "upstream.firstText"
                  ? "首个文本增量"
                  : step.type === "upstream.firstByte"
                    ? "上游首字节"
                    : step.type}
              </T>
              <T size={12} color={c().muted}>
                {"+" + step.ms + " ms"}
              </T>
            </View>
          ))}
        </View>
        <View class="flex-row justify-end gap-2 mt-4">
          <Action label="关闭" run={p.close} />
          <Action type="primary" label="新建同类测试" run={p.test} />
        </View>
      </View>
    </Scroll>
  );
}
