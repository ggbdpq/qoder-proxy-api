import {
  cleanup,
  colorScheme,
  computed,
  keymap,
  List,
  Scroll,
  setColorScheme,
  signal,
  Storage,
  Text,
  View,
} from "nsh";
import { Button, Input } from "nsh/base";
import { Application, Window } from "nsh/desktop";
import process from "process";

type Row = {
  id: string;
  at: number;
  protocol: string;
  alias: string;
  model?: string;
  state: string;
  firstByte?: number;
  firstText?: number;
  ms?: number;
  input?: number;
  output?: number;
  code?: string;
  steps: { type: string; ms: number; code?: string }[];
};
type State = {
  port?: number;
  engine?: string;
  instance?: string;
  attached?: boolean;
  models?: string[];
  rows: Row[];
  counts?: { active: number; ok: number; error: number; cancelled: number };
  notice?: string;
  gap?: boolean;
  routes: Record<string, string>;
  go?: boolean;
  quit?: boolean;
};
export type Client = (publish: (s: State) => void) => {
  send: (msg: string) => void;
  end: () => void;
};

const ink = "text-slate-900 dark:text-slate-100";
const dim = "text-slate-600 dark:text-slate-400";
const edge = "border-slate-200 dark:border-slate-700";
const surface = "bg-white dark:bg-slate-950";
const soft = "bg-slate-50 dark:bg-slate-900";
const accent = "text-blue-700 dark:text-blue-300";
const labels: Record<string, string> = {
  active: "在途",
  ok: "成功",
  error: "失败",
  cancelled: "已取消",
};
const names: Record<string, string> = {
  completions: "Chat",
  responses: "Responses",
  messages: "Messages",
};
const stages: Record<string, string> = {
  "request.start": "收到请求",
  "route.decision": "确定直连目标",
  "upstream.attempt": "调用 Provider",
  "upstream.firstByte": "上游首字节",
  "upstream.firstText": "首段文本",
  "upstream.failed": "上游失败",
  "request.end": "请求结束",
};
const ms = (v?: number) => (v == null ? "未知" : v + " ms");
const reasons: Record<string, string> = {
  MISSING_END: "上游截断，缺少 message.end",
  PROVIDER_ABORTED: "客户端已断开或取消",
  PROVIDER_TIMEOUT: "等待上游超时",
  PROVIDER_PROTOCOL_ERROR: "上游返回错误或无效事件",
  PROVIDER_UNAVAILABLE: "上游不可用，请检查连接",
  MODEL_NOT_FOUND: "请核对别名、目标和 Provider",
  UNSUPPORTED_CAPABILITY: "所选 Provider 不支持此能力",
  HTTP_400: "请求格式有误",
  HTTP_401: "本地鉴权失败",
  HTTP_413: "请求体超过 2 MiB",
};
const stateLabel = (row: Row) => (row.code === "MISSING_END" ? "缺终帧" : labels[row.state]);
const tone = (row: Row) =>
  row.state === "error"
    ? "text-red-600 dark:text-red-400"
    : row.state === "ok"
      ? "text-emerald-700 dark:text-emerald-400"
      : dim;
function Action(p: {
  text: string;
  run: () => void;
  primary?: boolean;
  chosen?: boolean;
  disabled?: boolean;
}) {
  return (
    <Button
      onPress={() => p.run()}
      accessibilityLabel={p.text}
      disabled={p.disabled}
      class={
        "h-8 rounded-md justify-center items-center px-3 focus-visible:ring-2 disabled:opacity-40 " +
        (p.primary
          ? "bg-blue-600 hover:bg-blue-700"
          : p.chosen
            ? "bg-blue-100 dark:bg-blue-950"
            : "hover:bg-slate-200 dark:hover:bg-slate-800")
      }
    >
      <Text class={"text-sm font-medium " + (p.primary ? "text-white" : p.chosen ? accent : ink)}>
        {p.text}
      </Text>
    </Button>
  );
}
function Detail(p: { row: Row; close: () => void }) {
  return (
    <Scroll class={"flex-1 p-5 " + surface}>
      <View class="flex-row items-center justify-between">
        <Text class={"font-bold text-lg " + ink}>请求详情</Text>
        <Action text="返回列表" run={p.close} />
      </View>
      <View selectable>
        <Text class={"text-xs py-2 " + dim}>{p.row.id}</Text>
      </View>
      <Text class={"py-2 font-semibold " + tone(p.row)}>
        {stateLabel(p.row) + "   " + (p.row.code ? (reasons[p.row.code] ?? p.row.code) : "")}
      </Text>
      <Text class={ink}>
        {names[p.row.protocol] +
          "   " +
          (p.row.alias || "未知") +
          " → " +
          (p.row.model || "未选定")}
      </Text>
      <Text class={"py-2 text-sm " + dim}>
        {"输入 " +
          (p.row.input ?? "未知") +
          "   输出 " +
          (p.row.output ?? "未知") +
          "   用时 " +
          ms(p.row.ms)}
      </Text>
      {p.row.steps.map((step) => (
        <View class={"py-3 border-b flex-row justify-between " + edge}>
          <Text class={"text-sm " + ink}>{stages[step.type]}</Text>
          <Text class={"text-sm " + dim}>{ms(step.ms)}</Text>
        </View>
      ))}
    </Scroll>
  );
}

export function Console(p: {
  node: string;
  script: string;
  client?: Client;
  testing?: boolean;
  monitor?: boolean;
}) {
  const s = signal<State>({ rows: [], routes: {} });
  const frozen = signal<Row[] | null>(null),
    selected = signal<Row | null>(null),
    routes = signal(false),
    collapsed = signal(false),
    narrow = signal(false);
  const query = signal(""),
    port = signal("8320"),
    range = signal(0),
    problem = signal(false),
    busy = signal(false),
    fault = signal("");
  const confirm = signal(false),
    preference = signal("ts");
  if (!p.testing && !p.client)
    void Storage.getItem("engine").then(
      (v) => {
        if (v === "go") preference.set(v);
      },
      () => {},
    );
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
    }
    s.set(next);
    if (target && target === next.engine) {
      preference.set(target);
      if (!p.testing && !p.client)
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
  function send(action: string, engine = "ts") {
    if (closed) return;
    if (p.monitor && action !== "quit" && action !== "read") return;
    if (!client || fault()) {
      if (action === "quit") quit();
      return;
    }
    if (pending) {
      if (!queued || action === "quit") queued = () => send(action, engine);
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
    client.send(JSON.stringify({ action, port: number, engine }) + "\n");
  }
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
  const toggle = () => collapsed.set(!collapsed());
  const pause = () => frozen.set(frozen() ? null : s().rows);
  cleanup(
    keymap.bind({
      "mod+b": toggle,
      "mod+p": pause,
      escape: () => {
        selected.set(null);
        routes.set(false);
      },
    }),
  );
  const rows = computed(() =>
    (frozen() ?? s().rows).filter(
      (r) =>
        (!problem() || r.state === "error") &&
        (!range() || Date.now() - r.at < range() * 60000) &&
        [names[r.protocol], r.id, r.model, r.alias, r.code]
          .join(" ")
          .toLowerCase()
          .includes(query().toLowerCase()),
    ),
  );
  const detail = computed(() => rows().find((r) => r.id === selected()?.id) ?? selected());
  const nav = computed(() => !collapsed() && !narrow());
  const mode = computed(() =>
    s().attached
      ? "只读附接"
      : s().engine
        ? s().engine?.toUpperCase() + " · offline 模拟"
        : "未启动",
  );
  const models = computed(() => s().models?.join("、") || (s().models ? "空目录" : "未知"));
  const theme = () => setColorScheme(colorScheme() === "dark" ? "light" : "dark");
  const field = "h-9 rounded-md px-3 text-sm focus:ring-2 " + ink + " " + soft;
  return (
    <Window
      id="main"
      title="Qoder · 网关控制台"
      defaultSize={{ width: 1120, height: 740 }}
      minSize={{ width: 560, height: 500 }}
      closeOnPress={false}
      onClosePress={() => send("quit")}
    >
      <View
        class={"flex-1 flex-row " + surface}
        onLayout={(e) => narrow.set(e.bounds.size.width < 900)}
      >
        {nav() && (
          <View class={"w-48 px-4 py-6 gap-3 border-r " + soft + " " + edge}>
            <View class="flex-row items-center gap-3 mb-6">
              <View class="w-8 h-8 bg-blue-600 rounded-lg items-center justify-center">
                <Text class="font-bold text-white text-lg">Q</Text>
              </View>
              <Text class={"text-lg font-bold " + ink}>Qoder</Text>
            </View>
            <Text class={"text-xs px-2 " + dim}>本机网关</Text>
            <Action text="请求追踪" chosen={!routes()} run={() => routes.set(false)} />
            <Action text="模型路由" chosen={routes()} run={() => routes.set(true)} />
            <View class="flex-1" />
            <Text class={"text-xs " + dim}>Ctrl B 收起导航</Text>
            <Text class={"text-xs " + dim}>Ctrl P 暂停跟随</Text>
            <Action text="切换明暗主题" run={theme} />
          </View>
        )}
        <View class="flex-1 p-4 gap-3">
          <View class="flex-row items-center gap-2">
            {!narrow() && <Action text={nav() ? "收起" : "展开"} run={toggle} />}
            <Text class={"text-lg flex-1 font-bold " + ink}>
              {routes() ? "模型路由" : "请求追踪"}
            </Text>
            {!nav() && (
              <Action text={routes() ? "请求" : "路由"} run={() => routes.set(!routes())} />
            )}
            {!nav() && <Action text="明暗" run={theme} />}
            {s().engine && !p.monitor && (
              <Action text="一键验证" primary disabled={busy()} run={() => send("verify")} />
            )}
            {!!s().port && !p.monitor && (
              <Action
                text={s().attached ? "断开" : "停止"}
                disabled={busy()}
                run={() => send("stop")}
              />
            )}
          </View>
          <View class={"rounded-lg border p-3 gap-2 " + edge + " " + soft}>
            <View class="flex-row items-center gap-3">
              <Text class={"font-semibold " + accent}>{mode()}</Text>
              <Text class={"text-sm " + ink}>{"127.0.0.1:" + (s().port ?? "")}</Text>
              {!s().port && !p.monitor && (
                <Input
                  testID="port"
                  accessibilityLabel="监听端口"
                  class={"w-20 " + field + " bg-white dark:bg-slate-800"}
                  value={port()}
                  onChange={(e) => port.set(e.value)}
                />
              )}
              {!s().port && !p.monitor && (
                <Action
                  text={preference() === "go" ? "启动 Go" : "启动离线"}
                  primary
                  disabled={busy()}
                  run={() => send("start", preference())}
                />
              )}
              {!s().port && preference() === "go" && (
                <Action text="用 TS" run={() => send("start", "ts")} />
              )}
              {!s().port && !p.monitor && (
                <Action text="只读附接" disabled={busy()} run={() => send("attach")} />
              )}
              {s().port != null && (
                <Text class={"text-sm " + dim}>
                  {"在途 " +
                    (s().counts?.active ?? "未知") +
                    "   失败 " +
                    (s().counts?.error ?? "未知")}
                </Text>
              )}
            </View>
            {s().engine && !p.monitor && (
              <View class="flex-row items-center gap-2">
                <Text class={"text-xs flex-1 " + dim}>
                  {confirm()
                    ? "切换时短暂断开，会话映射可能重置。"
                    : s().go
                      ? "TS 需要 Node · Go 使用原生网关"
                      : "Go 程序缺失 · 当前仅支持 TS"}
                </Text>
                {confirm() && <Action text="取消切换" run={() => confirm.set(false)} />}
                <Action
                  text={confirm() ? "确认切换" : s().engine === "ts" ? "切到 Go" : "切到 TS"}
                  disabled={!s().go || busy()}
                  run={() => {
                    if (confirm()) send("switch", s().engine === "ts" ? "go" : "ts");
                    confirm.set(!confirm());
                  }}
                />
              </View>
            )}
            <Text class={"text-xs " + dim} style={{ numberOfLines: 1 }}>
              {s().port
                ? "目录  " +
                  models() +
                  "    最近错误  " +
                  (s().rows.find((r) => r.state === "error")?.code ??
                    (s().attached ? "未知" : "无"))
                : "本地模拟无需账号。端口填 0 可随机分配，附接仅检查健康与目录。"}
            </Text>
          </View>
          <View selectable>
            <Text class={"text-xs " + (fault() || s().gap ? "text-orange-600" : dim)}>
              {fault() ||
                (busy()
                  ? "处理中…"
                  : (s().gap ? "事件缺口，统计已同步 · " : "") +
                    (s().notice || "启动离线服务后，点击一键验证查看请求。"))}
            </Text>
          </View>
          {routes() ? (
            <Scroll class="flex-1">
              <Text class={"font-semibold py-2 " + ink}>目录与别名</Text>
              <Text class={"text-sm mb-3 " + dim}>
                显式别名覆盖同名配置，目录只列模型。未命中时交给默认 Provider，失败留在原链路。
              </Text>
              {s().engine ? (
                Object.entries(s().routes).map(([alias, target]) => (
                  <View class={"flex-row py-3 border-b " + edge}>
                    <Text class={"w-36 " + ink}>{alias}</Text>
                    <Text class={accent}>{"→   offline / " + target}</Text>
                  </View>
                ))
              ) : (
                <Text class={dim}>当前连接没有路由元数据</Text>
              )}
            </Scroll>
          ) : (
            <View class="flex-1 flex-row gap-3">
              {(!detail() || !narrow()) && (
                <View class="flex-1 gap-2">
                  <View class="flex-row items-center gap-1">
                    <Input
                      accessibilityLabel="筛选"
                      placeholder="协议、别名或 ID"
                      class={"flex-1 " + field}
                      value={query()}
                      onChange={(e) => query.set(e.value)}
                    />
                    <Action
                      text={range() ? range() + " 分钟" : "全部时间"}
                      run={() => range.set(range() === 0 ? 5 : range() === 5 ? 60 : 0)}
                    />
                    <Action
                      text="只看失败"
                      chosen={problem()}
                      run={() => problem.set(!problem())}
                    />
                    <Action text={frozen() ? "恢复" : "暂停"} run={pause} />
                    <Action
                      text="导出"
                      disabled={!s().engine || busy() || p.monitor}
                      run={() => send("export")}
                    />
                  </View>
                  <View class={"px-3 py-2 flex-row rounded-md " + soft}>
                    <Text class={"text-xs w-24 " + dim}>协议</Text>
                    <Text class={"text-xs flex-1 " + dim}>别名 → 目标</Text>
                    {["首段", "总耗时", "状态"].map((x) => (
                      <Text class={"text-xs text-right w-16 " + dim}>{x}</Text>
                    ))}
                  </View>
                  <List
                    testID="requests"
                    class="flex-1"
                    each={rows()}
                    keyExtractor={(r) => r.id}
                    estimatedItemSize={46}
                    empty={
                      <Text class={"py-12 text-center " + dim}>
                        {s().attached ? "只读附接无法观测请求" : "暂无匹配的请求"}
                      </Text>
                    }
                  >
                    {(item) => (
                      <Button
                        onPress={() => selected.set(item())}
                        class={
                          "border-b flex-row items-center h-12 px-3 hover:bg-blue-50 dark:hover:bg-slate-800 " +
                          edge +
                          (selected()?.id === item().id ? " bg-blue-50 dark:bg-blue-950" : "")
                        }
                      >
                        <Text class={"text-sm w-24 " + ink}>{names[item().protocol]}</Text>
                        <Text class={"text-sm flex-1 " + dim} style={{ numberOfLines: 1 }}>
                          {(item().alias || "—") + " → " + (item().model || "—")}
                        </Text>
                        <Text class={"text-xs w-16 text-right " + dim}>{ms(item().firstText)}</Text>
                        <Text class={"text-xs w-16 text-right " + dim}>{ms(item().ms)}</Text>
                        <Text class={"text-sm w-16 text-right " + tone(item())}>
                          {stateLabel(item())}
                        </Text>
                      </Button>
                    )}
                  </List>
                </View>
              )}
              {detail() != null && (
                <View class={narrow() ? "flex-1" : "w-72 border-l " + edge}>
                  <Detail row={detail()!} close={() => selected.set(null)} />
                </View>
              )}
            </View>
          )}
        </View>
      </View>
    </Window>
  );
}
