const fs = require("node:fs");
const [dir, ...rounds] = process.argv.slice(2);
const read = (path) => JSON.parse(fs.readFileSync(dir + "/" + path, "utf8"));
const runs = rounds.map((name) => read(name + "/results.json"));
const env = read("environment.json");
const esc = (x) =>
  String(x).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const percent = (x) => (x == null ? "未测" : (x * 100).toFixed(2) + "%");
const end = runs.at(-1),
  last = rounds.at(-1);
const pass =
  env.dpi === 120 &&
  runs.length >= 2 &&
  runs.slice(-2).every((run) => run.length === 38 && run.every((x) => x.pass));
const names = {
  first: "首轮",
  second: "第二轮",
  third: "第三轮",
  final1: "最终包第一次",
  final2: "最终包第二次",
};
const display = (r) => names[r] || r;
const table = end
  .map((row) => {
    const peers = runs.map((run) => run.find((x) => x.tag === row.tag));
    const compare = peers
      .map(
        (r, i) =>
          '<td><a href="' +
          rounds[i] +
          "/" +
          r.tag +
          '-metrics.json">' +
          percent(r.rate) +
          "</a></td>",
      )
      .join("");
    const issue = [...row.issues, ...(row.missing ?? []).map((k) => k + " 未测")].join(" · ");
    return (
      '<tr><td><button data-tag="' +
      row.tag +
      '">' +
      row.tag.split("-")[0] +
      "　" +
      row.title +
      "</button></td>" +
      compare +
      "<td>" +
      (row.max?.toFixed(2) ?? "—") +
      "</td><td>" +
      (row.worst ?? "—") +
      " " +
      percent(row.local) +
      "</td><td>" +
      percent(row.nearEdge / row.changed) +
      "</td><td>" +
      percent(row.subpixel / row.pixels) +
      "</td><td>" +
      (row.pass ? "通过" : row.rate == null ? "未完成验证" : "未通过") +
      " " +
      esc(issue) +
      "</td></tr>"
    );
  })
  .join("");
const html =
  '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>QoderDesk · 实窗复核</title><style>body{margin:28px auto;max-width:1536px;padding:0 18px;background:#121419;color:#edeef3;font:14px/1.65 "Segoe UI","Microsoft YaHei UI";font-variant-numeric:tabular-nums}p{color:#b9bece}h1{font-size:23px}b,a{color:#c1bafa}a{text-decoration:none}button,select{cursor:pointer;background:#222536;color:#e3defc;border:1px solid #363a48;border-radius:6px;padding:6px 10px}td,th{text-align:right;border-bottom:1px solid #30343f;padding:5px 8px;white-space:nowrap}td:first-child{text-align:left}table{border-collapse:collapse;width:100%}th{background:#1a1b23;position:sticky;top:0}img{display:block;max-width:100%;margin-top:14px}section{display:flex;gap:14px;flex-wrap:wrap;align-items:center}code{overflow-wrap:anywhere}#grid{overflow:auto;max-height:70vh}</style>' +
  "<h1>QoderDesk · Windows 实窗验收　" +
  (pass ? "通过" : "未通过") +
  "</h1><p>HTML　" +
  esc(env.prototype) +
  "　SHA-256　<code>" +
  env.sha256 +
  "</code><br>便携包　" +
  esc(env.zip) +
  "　SHA-256　<code>" +
  env.zipHash +
  "</code><br>窗口 DPI　" +
  env.dpi +
  "　" +
  (env.dpi === 120 ? "已测 125%" : "未完成验证 Windows 125%") +
  '　·　<a href="environment.json">环境</a>　<a href="ref/scenes.json">场景</a>　<a href="live/1102-live.png">本地网关自检</a></p>' +
  "<p>同一原型的 2,167 条样例由隔离的本地管道提供。只在副本替换数据源、隔离单实例标识，EXE 与界面 bundle 保持原字节。真实双引擎和自检另测。没有遮罩、平移或重采样。任一通道差值大于 24 计入差异，整图限 1%，关键区限 3%，主要边界目标 2 px，超过 4 px 判失败。汇总中的边缘占比按差异像素中相邻高反差像素估算。色边占比按整图中原型通道跨度大于 72、实窗不超过 24 的差异像素统计，两者均未从结果中扣除。</p>" +
  '<section id="viewer"><b id="name"></b><select id="round">' +
  rounds
    .map(
      (r) =>
        '<option value="' +
        r +
        '" ' +
        (r === last ? "selected" : "") +
        ">" +
        display(r) +
        "</option>",
    )
    .join("") +
  '</select><select id="mode"><option value="-pair">并排</option><option value="-overlay">50% 叠图</option><option value="-heat">差异热图</option><option value="-zoom">前三处局部放大</option><option value="-html">原型</option><option value="">实窗</option></select><a id="original" target="_blank">原始像素</a><a id="metrics">差异数据</a><a id="dom">DOM</a><a id="uia">UIA</a><a id="pid">进程和 DPI</a></section><img id="image"><p>点选下表场景切换截图。放大图从左至右依次为 HTML、实窗、热图。原始数据保留每个区域的坐标、尺寸、偏差和计数。表内几何、局部及状态取末轮。未验证的区域单列，缺少实窗或状态不匹配不予放行。</p>' +
  '<div id="grid"><table><thead><tr><th>场景</th>' +
  rounds.map((r) => "<th>" + display(r) + "</th>").join("") +
  "<th>最大偏差 px</th><th>最差关键区</th><th>边缘占比</th><th>色边占比</th><th>状态</th></tr></thead><tbody>" +
  table +
  "</tbody></table></div>" +
  "<p>真实网关的健康检查、模型目录、用量和一键验证须保留。失败详情只显示脱敏错误码及建议。原型中的静态说明文字与实测状态存在差异。</p>" +
  '<script>const el=id=>document.getElementById(id);let tag="1366-dark";function show(){const p=el("round").value+"/"+tag;el("name").textContent=tag;el("image").src=el("original").href=p+el("mode").value+".png";el("metrics").href=p+"-metrics.json";el("dom").href="ref/"+tag+".json";el("uia").href=p+".json";el("pid").href=p.split("-")[0]+"-window.json"}for(const b of document.querySelectorAll("button"))b.onclick=()=>{tag=b.dataset.tag;show();el("viewer").scrollIntoView()};el("round").onchange=el("mode").onchange=show;show()</script></html>';
fs.writeFileSync(dir + "/index.html", html);
