import {
  cleanup,
  colorScheme,
  computed,
  keymap,
  Scroll,
  setColorScheme,
  signal,
  Storage,
  View,
  type InputRef,
  type ScrollRef,
} from "nsh";
import { Button, Dialog, Input } from "nsh/base";
import { Application, Window } from "nsh/desktop";
import process from "process";
import { fmt, scoped, summary, time, usage, type Row } from "./metrics";
import {
  Action,
  Chart,
  Cells,
  Dot,
  Detail,
  Icon,
  KV,
  Picker,
  T,
  border,
  c,
  endpoints,
  engineName,
  font,
  hover,
  labels,
  metricNames,
  names,
  providerIcon,
  rule,
  units,
} from "./Visual";

type State = {
  observedAt?: number;
  port?: number;
  engine?: string;
  instance?: string;
  seq?: number;
  attached?: boolean;
  models?: string[] | null;
  modelCount?: number;
  rows: Row[];
  counts?: { active: number; ok: number; error: number; cancelled: number };
  notice?: string;
  gap?: boolean;
  routes: Record<string, { provider: string; model: string }>;
  defaultProvider?: string;
  go?: boolean;
  quit?: boolean;
};
export type Client = (publish: (s: State) => void) => {
  send: (msg: string) => void;
  end: () => void;
};
const pages = ["请求追踪", "模型路由", "用量分析"];
const cases = {
  demo: "成功",
  early: "首段前失败",
  fail: "流中错误",
  cut: "缺少结束帧",
  slow: "取消",
};
const protoKeys = Object.keys(names);
export function Console(p: {
  node: string;
  script: string;
  client?: Client;
  testing?: boolean;
  monitor?: boolean;
}) {
  const s = signal<State>({ rows: [], routes: {} });
  const width = signal(1102),
    height = signal(812),
    collapsed = signal(false),
    drawer = signal(false);
  const narrow = () => width() <= 900,
    compact = () => width() <= 760,
    small = () => width() <= 1150,
    short = () => height() <= 810;
  const nav = () => !narrow() && !collapsed();
  const tab = signal(0),
    provider = signal(""),
    dialog = signal(""),
    selected = signal<Row | null>(null);
  const frozen = signal<{ rows: Row[]; seq?: number } | null>(null);
  const query = signal(""),
    status = signal("all"),
    protocol = signal("all"),
    range = signal(60),
    metric = signal(0),
    page = signal(1);
  const port = signal("8320"),
    busy = signal(false),
    fault = signal(""),
    confirm = signal(false),
    preference = signal("ts");
  const alias = signal(""),
    preview = signal(""),
    testProtocol = signal("responses"),
    scenario = signal("demo"),
    mode = signal("stream");
  const now = signal(Date.now());
  let search: InputRef | undefined, scroll: ScrollRef | undefined;
  const persist = !p.testing && !p.client;
  setColorScheme("dark");
  if (persist) {
    void Storage.getItem("theme").then(
      (v) => {
        if (v === "light") setColorScheme("light");
      },
      () => {},
    );
    void Storage.getItem("engine").then(
      (v) => {
        if (v === "go") preference.set(v);
      },
      () => {},
    );
  }
  function theme() {
    const value = colorScheme() === "dark" ? "light" : "dark";
    setColorScheme(value);
    if (persist)
      void Storage.setItem("theme", value).catch(() => s.set({ ...s(), notice: "偏好未保存" }));
  }
  let pending = false,
    closed = false,
    queued: (() => void) | undefined,
    target = "";
  let timer: ReturnType<typeof setTimeout>;
  function quit() {
    closed = true;
    Application.quit();
  }
  function receive(next: State) {
    pending = false;
    busy.set(false);
    clearTimeout(timer);
    if (next.quit) return quit();
    if (next.instance !== s().instance) {
      selected.set(null);
      frozen.set(null);
      confirm.set(false);
      if (!Object.values(next.routes).some((route) => route.provider === provider()))
        provider.set("");
      page.set(1);
      alias.set(Object.keys(next.routes)[0] ?? "");
      preview.set("");
    }
    if (
      !next.instance ||
      next.instance !== s().instance ||
      next.seq !== s().seq ||
      next.notice !== s().notice ||
      p.monitor
    )
      s.set(next);
    // 用采集时刻分桶，避免管道传输和绘制延迟改变快照的时间范围。
    now.set(next.observedAt ?? Date.now());
    if (target && target === next.engine) {
      preference.set(target);
      if (persist)
        void Storage.setItem("engine", target).catch(() => s.set({ ...s(), notice: "偏好未保存" }));
    }
    target = "";
    const run = queued;
    queued = undefined;
    run?.();
  }
  function connect() {
    const child = process.spawn(p.node, [p.script], { stdin: "pipe", lines: true });
    child.on("stdout", (line) => receive(JSON.parse(line)));
    child.on("exit", () => {
      if (!closed) {
        pending = false;
        busy.set(false);
        fault.set("管理进程退出，请重启控制台");
      }
    });
    return { send: (line: string) => child.write(line), end: () => child.end() };
  }
  let client: ReturnType<Client> | undefined;
  try {
    client = p.client ? p.client(receive) : connect();
  } catch {
    fault.set("启动失败，请检查便携包资源");
  }
  function send(action: string, engine = "ts", data: Record<string, unknown> = {}) {
    if (closed) return;
    if (p.monitor && action !== "quit" && action !== "read") return;
    if (!client || fault()) {
      if (action === "quit") quit();
      return;
    }
    if (pending) {
      if (!queued || action === "quit") queued = () => send(action, engine, data);
      return;
    }
    const number = Number(port());
    if (
      (action === "start" || action === "attach") &&
      (!/^\d+$/.test(port()) || number > 65535 || (action === "attach" && !number))
    ) {
      s.set({ ...s(), notice: "请输入 1 到 65535 的端口，托管可填 0 随机分配" });
      return;
    }
    if (action === "switch" || action === "start") target = engine;
    pending = true;
    busy.set(action !== "read");
    timer = setTimeout(() => fault.set("管理进程未响应，请重新打开"), 30000);
    client.send(JSON.stringify({ action, port: number, engine, ...data }) + "\n");
  }
  if (persist) send("read");
  const startEngine = () => (s().go ? preference() : "ts");
  const poll = setInterval(() => {
    if (s().port && !pending) send("read");
  }, 600);
  cleanup(() => {
    closed = true;
    clearInterval(poll);
    clearTimeout(timer);
    client?.end();
  });
  cleanup(Application.on("quitRequest", () => send("quit")));

  const providers = computed(() => [...new Set(Object.values(s().routes).map((r) => r.provider))]);
  const scope = computed(() => scoped(s().rows, now(), range(), provider()), {
    equals: (a, b) => a.length === b.length && a.every((r, i) => r === b[i]),
  });
  const stats = computed(() => summary(scope()));
  const rows = computed(() =>
    (frozen()?.rows ?? scope()).filter(
      (r) =>
        (status() === "all" || status() === r.state) &&
        (protocol() === "all" || protocol() === r.protocol) &&
        [
          r.id,
          r.provider,
          r.model,
          r.alias,
          r.code,
          labels[r.state],
          names[r.protocol],
          endpoints[r.protocol],
          time(r.at),
          r.stopReason,
        ]
          .join(" ")
          .toLowerCase()
          .includes(query().trim().toLowerCase()),
    ),
  );
  const pagesCount = () => Math.max(1, Math.ceil(rows().length / 15));
  const current = () => Math.min(page(), pagesCount());
  const visible = computed(() => rows().slice((current() - 1) * 15, current() * 15));
  const detail = computed(() => rows().find((r) => r.id === selected()?.id) ?? selected());
  const exportRows = () => (tab() === 0 ? rows() : scope());
  const usageStats = computed(() => usage(scope()));
  const gateway = () => (s().attached ? "只读附接" : s().engine ? "网关运行中" : "网关已停止");
  const canTest = () => !!s().engine && !p.monitor;
  const plotHeight = () =>
    short() ? 108 : Math.min(180, Math.max(112, Math.round(height() * 0.16)));
  const padding = () => (compact() ? 16 : small() ? 23 : width() >= 1500 ? 44 : 30);
  const field = () => ({
    ...border(),
    color: c().ink,
    fontSize: 14,
    fontFamily: font,
    height: 42,
    paddingHorizontal: 11,
    flex: 1,
  });
  function close() {
    dialog.set("");
    selected.set(null);
    drawer.set(false);
    confirm.set(false);
  }
  function show(name: string) {
    close();
    dialog.set(name);
  }
  function toggle() {
    if (narrow()) drawer.set(!drawer());
    else collapsed.set(!collapsed());
  }
  function resetFilters() {
    query.set("");
    status.set("all");
    protocol.set("all");
    page.set(1);
  }
  function go(index: number, upstream = "") {
    close();
    resetFilters();
    tab.set(index);
    provider.set(upstream);
    frozen.set(null);
    scroll?.scrollTo({ y: 0 });
  }
  function quick() {
    if (tab()) go(0);
    else close();
    setTimeout(() => {
      search?.focus();
      search?.setSelection(0, query().length);
    }, 0);
  }
  function pause() {
    frozen.set(frozen() ? null : { rows: scope(), seq: s().seq });
    page.set(1);
  }
  function exportLog() {
    send("export", "ts", {
      ids: exportRows().map((r) => r.id),
      through: frozen()?.seq ?? s().seq,
      instance: s().instance,
    });
    show("导出");
  }
  function openTest() {
    const row = detail();
    if (row) {
      testProtocol.set(row.protocol);
      mode.set(row.stream === false ? "json" : "stream");
    }
    scenario.set("demo");
    show(canTest() ? "发送测试" : "本地网关");
  }
  function verify() {
    show("本地网关");
    if (canTest()) send("verify");
  }
  function resolve() {
    const value = alias().trim(),
      route = Object.hasOwn(s().routes, value) ? s().routes[value] : null;
    preview.set(
      route
        ? "显式映射 · " + value + " → " + route.provider + " / " + route.model
        : "默认路由 · " +
            value +
            " → " +
            s().defaultProvider +
            " / " +
            value +
            "，由上游判断是否支持",
    );
  }
  cleanup(
    keymap.bind({
      "mod+b": toggle,
      "mod+k": quick,
      "mod+p": () => {
        if (!tab() && !dialog()) pause();
      },
      escape: close,
    }),
  );
  function Nav(p: {
    label: string;
    icon: string;
    run: () => void;
    selected?: boolean;
    upstream?: boolean;
    extra?: string;
  }) {
    return (
      <Button
        accessibilityLabel={p.label}
        onPress={() => p.run()}
        class={"flex-row items-center rounded-lg focus-visible:ring-2 " + (p.selected ? "" : hover)}
        style={{
          height: 37,
          marginBottom: 3,
          gap: 10,
          paddingHorizontal: small() ? 9 : 11,
          backgroundColor: p.selected ? c().pick : undefined,
        }}
      >
        <Icon name={p.icon} color={p.selected ? c().accent : c().muted} />
        <T grow size={13.5} bold={p.selected} color={p.selected ? c().accent : c().muted}>
          {p.label}
        </T>
        {p.upstream && <Dot color={s().port ? c().green : c().sub} size={6} />}
        {p.extra && (
          <T size={12} color={c().sub}>
            {p.extra}
          </T>
        )}
      </Button>
    );
  }
  function Rail() {
    return (
      <View
        testID="rail"
        role="navigation"
        style={{
          width: narrow() ? 242 : small() ? 196 : width() >= 1500 ? 240 : 218,
          height: "100%",
          backgroundColor: c().rail,
          paddingHorizontal: 13,
          borderRightWidth: 1,
          borderColor: c().line,
        }}
      >
        <View
          class="flex-row items-center"
          style={{
            height: 65,
            gap: small() ? 6 : 10,
            paddingLeft: small() ? 7 : 10,
            paddingRight: small() ? 2 : 4,
          }}
        >
          <Icon name="logo" size={25} />
          <T grow bold size={small() ? 15.5 : 16} spacing={-0.52}>
            Qoder Proxy
          </T>
          <Action label="收起侧栏" icon="panel" type="plain" onlyIcon run={toggle} />
        </View>
        <Scroll class="flex-1">
          <View style={{ paddingHorizontal: 1 }}>
            <Button
              accessibilityLabel="搜索请求"
              class={"flex-row items-center focus-visible:ring-2 " + hover}
              style={{
                ...border(),
                height: 35,
                gap: 10,
                marginTop: 6,
                marginBottom: 22,
                paddingHorizontal: small() ? 9 : 11,
                backgroundColor: c().canvas,
              }}
              onPress={quick}
            >
              <Icon name="search" />
              <T grow color={c().muted}>
                搜索请求
              </T>
              <T size={11} color={c().muted}>
                Ctrl K
              </T>
            </Button>
            {pages.map((label, i) => (
              <Nav
                label={label}
                icon={["pulse", "branch", "bars"][i]}
                selected={!provider() && tab() === i}
                run={() => go(i)}
              />
            ))}
            <View style={{ paddingLeft: 10, marginTop: 22, height: 27 }}>
              <T size={12} color={c().sub}>
                上游服务
              </T>
            </View>
            {providers().map((name) => (
              <Nav
                label={name}
                icon={providerIcon(name)}
                upstream
                selected={provider() === name}
                run={() => go(0, name)}
              />
            ))}
            {!providers().length && (
              <View style={{ paddingLeft: 10, height: 30 }}>
                <T size={12} color={c().sub}>
                  {s().attached ? "无观测接口" : "等待启动"}
                </T>
              </View>
            )}
            <View style={{ paddingLeft: 10, marginTop: 22, height: 27 }}>
              <T size={12} color={c().sub}>
                工具
              </T>
            </View>
            {!p.monitor && <Nav label="离线自检" icon="shield" run={verify} />}
          </View>
        </Scroll>
        <View style={{ borderTopWidth: 1, borderColor: c().line, paddingTop: 11, height: 125 }}>
          <Button
            class={"flex-row items-center rounded-lg focus-visible:ring-2 " + hover}
            style={{ paddingHorizontal: 8, gap: 10, height: 58, marginBottom: 5 }}
            onPress={() => dialog.set("本地网关")}
            accessibilityLabel="网关管理"
          >
            <View
              style={{
                padding: 3,
                borderRadius: 7,
                backgroundColor: s().port ? c().live : undefined,
              }}
            >
              <Dot color={s().port ? c().green : c().sub} />
            </View>
            <View class="flex-1 gap-1">
              <T>{gateway()}</T>
              <T size={11.5} mono color={c().sub}>
                {"127.0.0.1:" + (s().port ?? port())}
              </T>
            </View>
            <Icon name="down" size={14} />
          </Button>
          <Nav
            label="设置"
            icon="sliders"
            run={() => show("控制台设置")}
            extra={s().attached ? "只读" : engineName(s().engine ?? startEngine())}
          />
        </View>
      </View>
    );
  }
  function Header() {
    return (
      <View
        testID="top"
        role="toolbar"
        class="flex-row items-center"
        style={{
          ...rule(),
          height: width() <= 640 ? 51 : 57,
          gap: 9,
          paddingHorizontal: compact() ? 13 : small() ? 22 : 28,
        }}
      >
        {!nav() && <Action label="展开侧栏" type="plain" onlyIcon icon="panel" run={toggle} />}
        {width() > 640 && (
          <Button class="flex-row items-center gap-2" onPress={() => show("本地网关")}>
            <T color={c().muted}>本地网关</T>
            <T color={c().sub}>/</T>
          </Button>
        )}
        <T bold>{provider() || pages[tab()]}</T>
        <View
          style={{
            borderWidth: 1,
            borderColor: c().line,
            borderRadius: 5,
            paddingHorizontal: 6,
            height: 21,
            justifyContent: "center",
          }}
        >
          <T size={11} color={c().muted}>
            {s().attached ? "只读" : s().engine ? "模拟" : "离线"}
          </T>
        </View>
        <View class="flex-1" />
        <Action
          label="切换明暗主题"
          onlyIcon
          icon={colorScheme() === "dark" ? "sun" : "moon"}
          type="plain"
          run={theme}
        />
        <Action
          label="导出"
          icon="download"
          onlyIcon={width() <= 640}
          width={70}
          run={exportLog}
          disabled={!exportRows().length || !canTest() || busy()}
        />
        <Action
          label="发送测试"
          icon="play"
          type="solid"
          width={97}
          height={32}
          run={openTest}
          disabled={s().attached || p.monitor || busy()}
        />
      </View>
    );
  }
  function Head() {
    return (
      <View
        class="flex-row items-center justify-between"
        style={{ height: tab() === 1 ? 35 : 32, marginBottom: short() ? 12 : 21 }}
      >
        <T bold size={width() > 640 ? 22 : 20}>
          {tab() ? pages[tab()] : provider() || "流量概览"}
        </T>
        {tab() === 1 ? (
          <Action label="引擎设置" icon="sliders" run={() => show("本地网关")} />
        ) : (
          <View
            role="group"
            testID="period"
            class="flex-row items-center"
            style={{ backgroundColor: c().tint, padding: 3, borderRadius: 8 }}
          >
            {[15, 30, 60].map((n) => (
              <Action
                type="choice"
                label={n === 60 ? "1 小时" : n + " 分钟"}
                chosen={range() === n}
                width={n === 60 ? 54 : 61}
                height={26}
                size={12}
                run={() => {
                  range.set(n);
                  page.set(1);
                  frozen.set(null);
                }}
              />
            ))}
          </View>
        )}
      </View>
    );
  }
  function Overview() {
    return (
      <View>
        <View class="flex-row" style={{ height: short() ? 73 : 75, gap: 17 }}>
          {metricNames.map((label, i) => (
            <Button
              testID={"metric" + i}
              accessibilityLabel={label}
              onPress={() => metric.set(i)}
              class="flex-1 focus-visible:ring-2"
              style={{ paddingTop: 6 }}
            >
              <View class="flex-row items-center" style={{ height: 20, gap: 7, paddingLeft: 1 }}>
                <Dot color={metric() === i ? c().plot : c().sub} />
                <T size={12.5} color={metric() === i ? c().accent : c().muted}>
                  {label}
                </T>
              </View>
              <View
                class="flex-row items-center"
                style={{ height: short() ? 33 : 35, marginTop: 3, gap: 4 }}
              >
                <T size={compact() ? 21 : short() ? 25 : 27} spacing={-0.32} bold>
                  {fmt(stats()[i])}
                </T>
                {stats()[i] != null && (
                  <View style={{ paddingTop: 9 }}>
                    <T size={compact() ? 12 : 14} color={c().muted}>
                      {units[i]}
                    </T>
                  </View>
                )}
              </View>
            </Button>
          ))}
        </View>
        <Chart
          rows={scope()}
          now={now()}
          minutes={range()}
          metric={metric()}
          height={plotHeight()}
          compact={compact()}
        />
        <View style={{ marginTop: short() ? 19 : 24, borderTopWidth: 1, borderColor: c().line }}>
          <View
            class={compact() ? "gap-2" : "flex-row items-center"}
            style={{ paddingTop: short() ? 15 : 20, paddingBottom: short() ? 12 : 14 }}
          >
            <View
              class="flex-row items-center"
              style={{ gap: 7, paddingTop: 2, flex: compact() ? undefined : 1 }}
            >
              <T size={16} bold>
                请求日志
              </T>
              <T size={12} color={c().sub}>
                {fmt(rows().length) + " 条" + (frozen() ? " · 已暂停" : "")}
              </T>
            </View>
            <View
              role="group"
              testID="filters"
              class="flex-row items-center"
              style={{ gap: small() ? 6 : 7 }}
            >
              <View
                class="flex-row items-center focus-within:ring-1"
                style={{
                  ...border(),
                  paddingHorizontal: 9,
                  height: 32,
                  gap: 6,
                  width: width() <= 1005 ? 130 : 150,
                  flex: compact() ? 1 : undefined,
                }}
              >
                <Icon name="search" size={14} />
                <Input
                  ref={(v) => (search = v)}
                  testID="search"
                  accessibilityLabel="搜索请求"
                  placeholder="查找请求…"
                  value={query()}
                  style={{ fontSize: 12, fontFamily: font, color: c().ink, flex: 1, height: 28 }}
                  onChange={(e) => {
                    query.set(e.value);
                    page.set(1);
                  }}
                />
              </View>
              <Picker
                label="筛选协议"
                values={{ all: "全部协议", ...names }}
                value={protocol()}
                set={(v) => {
                  protocol.set(v);
                  page.set(1);
                }}
                width={94}
              />
              <Picker
                label="筛选状态"
                values={{ all: "全部状态", ...labels }}
                value={status()}
                set={(v) => {
                  status.set(v);
                  page.set(1);
                }}
                width={86}
              />
              <Action
                label={frozen() ? "跟随" : "暂停"}
                icon={frozen() ? "play" : "pause"}
                size={12}
                height={32}
                width={62}
                run={pause}
              />
            </View>
          </View>
          <View
            testID="columns"
            role="row"
            class="flex-row items-center"
            style={{ ...rule(), borderTopWidth: 1, height: 35, backgroundColor: c().rail }}
          >
            <Cells width={width()} />
          </View>
          {visible().map((r, i) => (
            <Button
              testID={"row" + i}
              accessibilityLabel={labels[r.state] + " " + r.id}
              class={"flex-row items-center focus-visible:ring-2 " + hover}
              style={{ ...rule(), height: short() ? 43 : width() >= 1500 ? 50 : 47 }}
              onPress={() => selected.set(r)}
            >
              <Cells width={width()} row={r} />
            </Button>
          ))}
          {!rows().length ? (
            <View class="items-center gap-3 py-8">
              <T color={c().muted}>
                {fault() ||
                  (busy()
                    ? "处理中…"
                    : s().attached
                      ? "只读附接仅提供健康与目录，此网关没有可用的请求观测通道"
                      : !s().engine
                        ? "网关未启动，离线模拟无需账号"
                        : scope().length
                          ? "没有匹配的请求"
                          : "当前时间范围暂无请求")}
              </T>
              {!s().port ? (
                <Action label="管理服务" run={() => show("本地网关")} />
              ) : scope().length ? (
                <Action label="清除筛选" run={resetFilters} />
              ) : (
                canTest() && <Action label="离线自检" run={verify} />
              )}
            </View>
          ) : (
            <View class="flex-row items-center gap-3 py-4">
              <T grow size={12} color={c().muted}>
                {"第 " + current() + " / " + pagesCount() + " 页"}
              </T>
              {[-1, 1].map((d) => (
                <Action
                  label={d === 1 ? "下一页" : "上一页"}
                  icon={d === 1 ? "next" : "back"}
                  type="plain"
                  size={12}
                  run={() => {
                    page.set(current() + d);
                    scroll?.scrollTo({ y: short() ? 360 : 280 + plotHeight() });
                  }}
                  disabled={d === 1 ? current() === pagesCount() : current() === 1}
                />
              ))}
            </View>
          )}
        </View>
      </View>
    );
  }
  function Routes() {
    const links = () => Object.entries(s().routes);
    return (
      <View>
        <T wrap size={14} color={c().muted}>
          {links().length
            ? "查看每个模型别名的实际目标。当前为" +
              (providers().length > 1 ? "多上游" : "本地") +
              "离线演示。"
            : "当前连接没有路由元数据"}
        </T>
        {!!links().length && (
          <View>
            <View
              style={{ marginTop: 19, marginBottom: 26, borderTopWidth: 1, borderColor: c().line }}
            >
              {links().map(([key, target], i) => (
                <Button
                  class={"flex-row items-center focus-visible:ring-2 " + hover}
                  style={{ ...rule(), paddingHorizontal: 7, height: 80, gap: 13 }}
                  onPress={() => {
                    alias.set(key);
                    resolve();
                    scroll?.scrollTo({ y: links().length * 80 });
                  }}
                >
                  <View
                    class="items-center justify-center"
                    style={{ width: 35, height: 35, backgroundColor: c().tint, borderRadius: 9 }}
                  >
                    <Icon name={providerIcon(target.provider)} size={19} color={c().accent} />
                  </View>
                  <View class="gap-1" style={{ width: compact() ? "36%" : "26%" }}>
                    <T size={14}>{key}</T>
                    <T size={12} color={c().muted}>
                      模型别名
                    </T>
                  </View>
                  <Icon name="arrow" size={16} color={c().sub} />
                  <View
                    role="group"
                    testID={"model" + i}
                    class="gap-1"
                    style={{ width: compact() ? "36%" : "27%" }}
                  >
                    <T size={14}>{target.model}</T>
                    <T size={12} color={c().muted}>
                      {target.provider}
                    </T>
                  </View>
                  {!compact() && (
                    <T grow size={12} color={c().muted}>
                      显式映射
                    </T>
                  )}
                  <Icon name="next" size={16} />
                </Button>
              ))}
            </View>
            <T bold size={17}>
              路由预览
            </T>
            <View style={{ marginTop: 10, marginBottom: 16 }}>
              <T wrap size={12} color={c().muted}>
                只在本地解析，不发出请求。别名未命中时，原模型名交给默认上游判断。
              </T>
            </View>
            <View role="group" testID="preview" class="flex-row items-center" style={{ gap: 9 }}>
              <Input
                style={field()}
                testID="alias"
                accessibilityLabel="模型名或别名"
                placeholder="输入模型名或别名"
                value={alias()}
                maxLength={80}
                onChange={(e) => {
                  alias.set(e.value);
                  preview.set("");
                }}
              />
              <Action
                type="primary"
                label="预览路由"
                width={76}
                height={33}
                disabled={!alias().trim()}
                run={resolve}
              />
            </View>
            {!!preview() && (
              <View class="mt-4">
                <T wrap color={c().accent}>
                  {preview()}
                </T>
              </View>
            )}
            <View
              role="group"
              testID="note"
              style={{
                marginTop: 20,
                paddingHorizontal: 15,
                paddingVertical: 13,
                backgroundColor: c().tint,
                borderRadius: 10,
              }}
            >
              <T wrap line={22} color={c().muted}>
                {"本次演示的默认上游为 " +
                  s().defaultProvider +
                  "。已选上游返回失败时，网关会保留原始失败状态，不自动重试其他服务。"}
              </T>
            </View>
          </View>
        )}
      </View>
    );
  }
  function Usage() {
    const total = () => usageStats().total ?? 0;
    const groups = computed(() =>
      providers().map((name) => {
        const requests = scope().filter((r) => r.provider === name);
        return { name, count: requests.length, ...usage(requests) };
      }),
    );
    return (
      <View>
        <T size={14} line={22} color={c().muted}>
          已记录用量
        </T>
        <View
          role="group"
          testID="amount"
          class="flex-row items-center gap-2"
          style={{ height: 50, marginTop: 3, marginBottom: 30 }}
        >
          <T size={32} spacing={-1}>
            {fmt(usageStats().total)}
          </T>
          <View style={{ paddingTop: 12 }}>
            <T size={14} color={c().muted}>
              tokens
            </T>
          </View>
        </View>
        <View class="flex-row items-center" style={{ gap: 9, height: 18 }}>
          <Dot color={c().plot} />
          <T size={12} color={c().muted}>
            {"输入 " + fmt(usageStats().input)}
          </T>
          <View style={{ marginLeft: 9 }}>
            <Dot color={c().fill} />
          </View>
          <T size={12} color={c().muted}>
            {"输出 " + fmt(usageStats().output)}
          </T>
        </View>
        {groups().map((g, i) => (
          <View
            role="group"
            testID={"usage" + i}
            class="flex-row items-center"
            style={{ ...rule(), height: 92.7, gap: compact() ? 10 : 20, paddingHorizontal: 5 }}
          >
            <View style={{ width: compact() ? 105 : 132 }}>
              <T size={14} line={22}>
                {g.name}
              </T>
              <T size={12} line={19} color={c().sub}>
                {g.count + " 次请求"}
              </T>
            </View>
            <View
              role="group"
              testID={"bar" + i}
              class="flex-1 flex-row overflow-hidden"
              style={{ backgroundColor: c().tint, height: 11, borderRadius: 4 }}
            >
              <View style={{ backgroundColor: c().plot, flexGrow: g.input ?? 0 }} />
              <View style={{ backgroundColor: c().fill, flexGrow: g.output ?? 0 }} />
              <View style={{ flexGrow: total() - (g.total ?? 0) }} />
            </View>
            <View class="items-end" style={{ width: compact() ? 90 : 128 }}>
              <T size={14} line={22}>
                {fmt(g.total)}
              </T>
              <Button
                class={"flex-row items-center justify-center rounded " + hover}
                style={{ width: 63, height: 30, gap: 7 }}
                onPress={() => go(0, g.name)}
              >
                <T size={12} color={c().accent}>
                  明细
                </T>
                <Icon name="next" size={12} />
              </Button>
            </View>
          </View>
        ))}
        <View
          role="group"
          testID="note"
          style={{
            marginTop: 22,
            paddingHorizontal: 15,
            paddingVertical: 13,
            backgroundColor: c().tint,
            borderRadius: 10,
          }}
        >
          <T wrap line={22} color={c().muted}>
            {s().attached
              ? "只读附接没有请求用量。"
              : !s().engine
                ? "网关未启动，暂无可用统计。"
                : "本页展示模拟用量。" +
                  usageStats().unknown +
                  " 条请求没有返回用量，未计入总数。这里的数字不能用于结算。"}
          </T>
        </View>
      </View>
    );
  }
  function Service() {
    const modelList = () =>
      s().modelCount != null
        ? s().modelCount + " 个可见模型"
        : s().models?.join("、") || (s().models ? "空目录" : "未知");
    const active = () => !!s().counts?.active;
    const counts = () => s().counts;
    const notice = () => fault() || (busy() ? "处理中…" : s().notice);
    function Engine(p: { value: string }) {
      const current = () => p.value === s().engine;
      const title = () => engineName(p.value);
      return (
        <Button
          accessibilityLabel={current() ? title() : p.value === "go" ? "切到 Go" : "切到 TS"}
          class={"flex-row items-center focus-visible:ring-2 " + (current() ? "" : hover)}
          disabled={current() || busy() || active() || confirm()}
          onPress={() => confirm.set(true)}
          style={{
            ...border(),
            borderRadius: 10,
            borderColor: current() ? c().bright : c().line,
            backgroundColor: current() ? c().soft : undefined,
            marginTop: 9,
            paddingHorizontal: 13,
            minHeight: 67,
            gap: 11,
          }}
        >
          <View class="flex-1" style={{ gap: 3 }}>
            <T bold size={13.5}>
              {title()}
            </T>
            <T size={12} color={c().muted}>
              {p.value === "go" ? "本地 Go 引擎，不改变模型路由" : "本地 TypeScript 网关"}
            </T>
          </View>
          <Icon
            name={current() ? "check" : "next"}
            size={15}
            color={current() ? c().accent : c().sub}
          />
        </Button>
      );
    }
    if (s().engine)
      return (
        <View>
          <T size={13.5} line={24} wrap color={c().muted}>
            {"健康检查" +
              (fault() ? "中断" : "通过") +
              " · 目录 " +
              modelList() +
              " · 推理" +
              (counts()?.ok ? "成功" : "未验证")}
          </T>
          <KV label="服务地址" value={"127.0.0.1:" + s().port} />
          <KV label="服务状态" value={gateway()} />
          <KV label="在途请求" value={(counts()?.active ?? "—") + " 条"} />
          <View style={{ marginTop: 23 }}>
            <T size={14} line={22} bold>
              网关引擎
            </T>
          </View>
          <Engine value="ts" />
          {s().go && <Engine value="go" />}
          <View style={{ marginTop: 12 }}>
            <T size={13.5} line={24} wrap color={c().muted}>
              {confirm()
                ? "切换时短暂断开，当前实例的追踪记录将清空。若启动失败会尝试恢复。"
                : counts()
                  ? "实例累计 · 成功 " +
                    counts()?.ok +
                    " · 失败 " +
                    counts()?.error +
                    " · 取消 " +
                    counts()?.cancelled
                  : "等待请求统计"}
            </T>
            {!!notice() && (
              <T wrap color={c().muted}>
                {notice()}
              </T>
            )}
          </View>
          {!p.monitor && (
            <View
              role="toolbar"
              testID="actions"
              class="flex-row items-center"
              style={{ marginTop: 22, gap: 9 }}
            >
              {confirm() ? (
                <>
                  <Action label="取消切换" run={() => confirm.set(false)} />
                  <View class="flex-1" />
                  <Action
                    type="primary"
                    disabled={busy() || active()}
                    label="确认切换"
                    run={() => {
                      confirm.set(false);
                      send("switch", s().engine === "go" ? "ts" : "go");
                    }}
                  />
                </>
              ) : (
                <>
                  <Action
                    label="一键验证"
                    height={36}
                    disabled={busy()}
                    run={() => send("verify")}
                  />
                  <View class="flex-1" />
                  <Action label="关闭" width={59} height={36} run={close} />
                  <Action
                    type="primary"
                    height={36}
                    width={84}
                    label="停止服务"
                    disabled={busy() || active()}
                    run={() => send("stop")}
                  />
                </>
              )}
            </View>
          )}
        </View>
      );
    return (
      <View class="gap-3">
        {!s().port ? (
          <View class="gap-3">
            <T color={c().muted} wrap>
              托管仅连接本机模拟上游。端口填 0 可随机分配。只读附接仅检查健康与模型目录。
            </T>
            <View class="flex-row items-center gap-2">
              <T>127.0.0.1</T>
              <Input
                testID="port"
                accessibilityLabel="监听端口"
                value={port()}
                style={field()}
                onChange={(e) => port.set(e.value)}
              />
              <Action
                label={startEngine() === "go" ? "启动 Go" : "启动离线"}
                type="solid"
                disabled={busy()}
                run={() => send("start", startEngine())}
              />
              {startEngine() === "go" && (
                <Action label="用 TS" disabled={busy()} run={() => send("start", "ts")} />
              )}
              <Action label="只读附接" disabled={busy()} run={() => send("attach")} />
            </View>
          </View>
        ) : (
          <View>
            <KV label={gateway()} value={"127.0.0.1:" + s().port} />
            <KV label="健康检查" value={fault() ? "连接中断" : "通过"} />
            <KV label="模型目录" value={modelList()} />
            <KV label="模拟推理" value="只读，未测试" />
            <T wrap color={c().muted}>
              未提供只读观测通道。断开不会停止外部进程。
            </T>
            <Action label="断开" disabled={busy()} run={() => send("stop")} />
          </View>
        )}
        <View selectable>
          <T wrap color={c().muted}>
            {notice()}
          </T>
        </View>
      </View>
    );
  }
  function Popup() {
    const managed = () => dialog() === "本地网关" && !!s().engine;
    return (
      <Dialog
        animation="none"
        accessibilityLabel={dialog()}
        onOpenChange={close}
        backdropStyle={{ backgroundColor: c().shade, backdropFilter: "blur(2px)" }}
        style={{
          margin: "auto",
          width: Math.min(width() - 32, managed() ? 450 : 464),
          ...border(),
          borderRadius: managed() ? 17 : 15,
          backgroundColor: c().bg,
          paddingHorizontal: managed() ? 21 : 20,
          paddingTop: managed() ? 18 : 20,
          paddingBottom: managed() ? 22 : 20,
          gap: managed() ? 18 : 16,
        }}
      >
        <View class="flex-row items-center">
          <T grow size={17} bold>
            {dialog()}
          </T>
          <Action
            label={managed() ? "关闭网关管理" : "关闭"}
            type="plain"
            icon="close"
            onlyIcon
            run={close}
          />
        </View>
        {dialog() === "本地网关" ? (
          managed() && height() < 660 ? (
            <Scroll style={{ height: height() - 120 }}>
              <Service />
            </Scroll>
          ) : (
            <Service />
          )
        ) : dialog() === "导出" ? (
          <View selectable>
            <T wrap>{busy() ? "正在导出…" : fault() || s().notice}</T>
          </View>
        ) : dialog() === "控制台设置" ? (
          <View class="gap-3">
            <Action label="网关管理" icon="server" run={() => show("本地网关")} />
            <Action label="切换明暗主题" icon="sun" run={theme} />
            <T wrap color={c().muted}>
              成功率按已结束请求计算。首段 P95 只统计成功流中的首个文本增量，总耗时 P95
              只统计成功请求。统计限当前实例最近 2,048 个事件，列表筛选不影响概览。
            </T>
            <T size={12} color={c().sub}>
              Ctrl K 搜索 · Ctrl B 导航 · Ctrl P 暂停或跟随
            </T>
          </View>
        ) : (
          <View class="gap-4">
            <T wrap color={c().muted}>
              仅使用本机模拟上游，测试请求会计入当前模拟实例。取消场景使用流式请求。
            </T>
            <View class="flex-row gap-2">
              <Picker
                label="请求协议"
                values={names}
                value={testProtocol()}
                set={(v) => testProtocol.set(v)}
                width={122}
              />
              <Picker
                label="返回模式"
                values={{ stream: "SSE 流式", json: "JSON" }}
                value={mode()}
                set={(v) => {
                  mode.set(v);
                  if (v === "json" && scenario() === "slow") scenario.set("demo");
                }}
                width={110}
              />
              <Picker
                label="测试结果"
                values={cases}
                value={scenario()}
                set={(v) => {
                  scenario.set(v);
                  if (v === "slow") mode.set("stream");
                }}
                width={140}
              />
            </View>
            <Action
              label="发送本地测试"
              type="solid"
              disabled={!canTest() || busy()}
              run={() => {
                send("test", "ts", {
                  protocol: protoKeys.indexOf(testProtocol()),
                  model: scenario(),
                  stream: mode() === "stream",
                });
                if (tab()) go(0);
                else close();
              }}
            />
          </View>
        )}
      </Dialog>
    );
  }
  return (
    <Window
      id="main"
      title="Qoder · 网关控制台"
      defaultSize={{ width: 1102, height: 812 }}
      minSize={{ width: 560, height: 500 }}
      closeOnPress={false}
      onClosePress={() => send("quit")}
    >
      <View
        class="flex-1 flex-row"
        style={{ backgroundColor: c().bg }}
        onLayout={(e) => {
          width.set(e.bounds.size.width);
          height.set(e.bounds.size.height);
          if (!narrow()) drawer.set(false);
        }}
      >
        {nav() && <Rail />}
        <View class="flex-1">
          <Header />
          <Scroll testID="requests" ref={(v) => (scroll = v)} class="flex-1">
            <View
              style={{
                paddingHorizontal: padding(),
                paddingTop: short() || compact() ? 20 : width() >= 1500 ? 32 : 25,
                paddingBottom: 22,
              }}
            >
              {!!(
                fault() ||
                s().gap ||
                (!s().port && s().notice) ||
                s().notice?.startsWith("操作失败")
              ) && (
                <View class="mb-3">
                  <T wrap color={c().red}>
                    {fault() || (s().gap ? "事件有缺口，仅显示保留的请求" : s().notice)}
                  </T>
                </View>
              )}
              <Head />
              {tab() === 0 ? <Overview /> : tab() === 1 ? <Routes /> : <Usage />}
            </View>
          </Scroll>
        </View>
        {drawer() && (
          <Dialog
            accessibilityLabel="导航"
            animation="none"
            backdropStyle={{ backgroundColor: "#080a1859" }}
            style={{ position: "absolute", left: 0, top: 0, bottom: 0 }}
            onOpenChange={close}
          >
            <Rail />
          </Dialog>
        )}
        {dialog() !== "" && <Popup />}
        {detail() && (
          <Dialog
            accessibilityLabel="请求详情"
            animation="none"
            backdropStyle={{ backgroundColor: c().shade, backdropFilter: "blur(2px)" }}
            onOpenChange={close}
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              width: 425,
              backgroundColor: c().bg,
              borderColor: c().line,
              borderLeftWidth: 1,
            }}
          >
            <View
              class="flex-row items-center"
              style={{ ...rule(), height: 62, paddingHorizontal: 21 }}
            >
              <T size={17} grow bold>
                请求详情
              </T>
              <Action label="返回列表" icon="close" onlyIcon type="plain" run={close} />
            </View>
            <Detail row={detail()!} engine={s().engine} close={close} test={openTest} />
          </Dialog>
        )}
      </View>
    </Window>
  );
}
