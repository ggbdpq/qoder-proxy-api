// 同一顺序驱动浏览器和独立的打包窗口。窄窗口先展开导航再点击。
const trace = {
  title: "h1",
  period: ".segment",
  ...Object.fromEntries([0, 1, 2, 3].map((i) => ["metric" + i, ".kpi:nth-child(" + (i + 1) + ")"])),
  plot: ".plot",
  filters: ".qfilters",
  protocol: "#proto",
  status: "#state",
  follow: "#follow",
  columns: ".trow.title",
  row0: "button.trow",
  row1: "button.trow:nth-child(3)",
  ...Object.fromEntries(
    Array.from({ length: 7 }, (_, i) => ["cell" + i, "button.trow > :nth-child(" + (i + 1) + ")"]),
  ),
};
const overview = [
  "metric0",
  "metric1",
  "metric2",
  "metric3",
  "plot",
  "filters",
  "columns",
  "row0",
  "row1",
];
const shared = {
  rail: ".rail",
  top: ".top",
  theme: "[data-theme-icon]",
  send: ".top .solid",
  export: ".top .border",
};
const details = {
  drawer: "dialog",
  heading: ".modalhead",
  issue: ".issue",
  route: ".kv",
  water: ".water",
  events: ".steps",
};
const routes = {
  title: "h1",
  route: ".route",
  model: ".route .rmodel",
  preview: "form",
  alias: "#alias",
  resolve: "form button",
  note: ".quiet",
};
const usage = {
  title: "h1",
  amount: ".page .head + div + div",
  usage: ".usage",
  bar: ".usebar",
  detail: ".usage button",
  note: ".quiet",
};
const service = {
  modal: "dialog",
  heading: ".modalhead",
  address: ".kv",
  engine: ".option",
  go: ".option:nth-last-of-type(1)",
  actions: ".actions",
};
// 第三项为 UIA 必需状态。所有场景还按原型逐条核对日志编号、数量与当前指标。
const scenes = [
  ["dark", "深色首页", "请求总数每分钟趋势"],
  ["success", "成功率", "成功率每分钟趋势", ["成功率"]],
  ["first", "首段 P95", "首段 P95每分钟趋势", ["首段 P95"]],
  ["elapsed", "总耗时 P95", "总耗时 P95每分钟趋势", ["总耗时 P95"]],
  ["failed", "失败筛选", "失败", ["请求总数", "失败筛选"]],
  ["messages", "协议叠加", "Messages", ["协议叠加"]],
  ["paused", "暂停", "跟随", ["暂停"]],
  ["resume", "恢复", "暂停", ["跟随"]],
  ["failure", "失败详情", "未知", ["请求追踪", "第二行"], details],
  ["gateway", "网关管理", "网关引擎", ["返回列表", "网关管理"], service],
  ["provider", "上游筛选", "Cloud Agents", ["关闭", "Cloud Agents"]],
  ["routes", "模型路由", "路由预览", ["模型路由"], routes],
  ["usage", "用量分析", "输入 1,368,581", ["用量分析"], usage],
  ["light", "浅色首页", "请求总数每分钟趋势", ["请求追踪", "切换明暗主题"]],
  ["lightFailure", "浅色失败详情", "未知", ["第二行"], details],
  ["lightUsage", "浅色用量", "输出 820,223", ["返回列表", "用量分析"], usage],
  ["lightRoutes", "浅色路由", "路由预览", ["模型路由"], routes],
  ["lightService", "浅色管理", "网关引擎", ["网关管理"], service],
];
module.exports = scenes.map(([id, title, expect, steps = [], regions = trace]) => ({
  id,
  title,
  expect,
  steps,
  trace: regions === trace,
  regions: { ...shared, ...regions },
  critical: regions === trace ? overview : Object.keys(regions),
  sizes: [
    "dark",
    "failure",
    "gateway",
    "routes",
    "usage",
    "light",
    "lightFailure",
    "lightRoutes",
    "lightUsage",
    "lightService",
  ].includes(id)
    ? [1366, 1102, 800]
    : [1366],
}));
