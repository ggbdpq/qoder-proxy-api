const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  { chromium } = require("playwright");
const [ref, dir] = process.argv.slice(2);
const read = (file) => JSON.parse(fs.readFileSync(file + ".json", "utf8"));
const scenes = read(ref + "/scenes");
const result = [];
const pct = (v) => (100 * v).toFixed(2) + "%";

function inspect(s, base, tree, scale, width, height) {
  const byId = (id) => tree.find((e) => e.id === id)?.rect;
  const find = (name, role) =>
    tree.find((e) => e.name === name && (!role || role === e.role))?.rect;
  const text = tree.map((e) => e.name);
  const issues = [];
  const check = (condition, error) => {
    if (!condition) issues.push(error);
  };
  const modal = !!(s.regions.modal || s.regions.drawer);
  if (!modal) check(!!byId("requests"), "主区缺失");
  check(text.includes(s.expect), "缺少 " + s.expect);
  if (s.trace) {
    check(text.includes(base.count), "数量与冻结状态不符");
    const ids = tree.filter((e) => /^row\d+$/.test(e.id)).map((e) => e.name.split(" ").at(-1));
    check(JSON.stringify(ids) === JSON.stringify(base.ids), "日志编号或排序不同");
    check(text.includes(base.following ? "暂停" : "跟随"), "跟随状态不符");
    if (base.filter === "err") check(text.includes("失败"), "状态筛选失效");
    if (base.protocolFilter === "2") check(text.includes("Messages"), "协议筛选失效");
    if (base.provider === 2)
      check(text.includes("Cloud Agents") && text.includes("738 条"), "选择上游未更新");
  }
  if (s.regions.drawer)
    check(
      text.includes("req_1a539b") &&
        text.includes("HTTP 200") &&
        text.includes("流式响应未正常结束"),
      "详情状态错误",
    );
  if (s.regions.modal)
    check(text.includes("127.0.0.1:8320") && text.includes("切到 Go"), "管理状态错误");
  if (s.regions.usage)
    check(
      text.some((x) => x.includes("38 条请求")) && text.includes("2,188,804"),
      "未知用量/总量错误",
    );
  if (s.regions.route && !s.regions.drawer)
    check(
      text.some((x) => x.includes("qoder-auto") && x.includes("Gateway")),
      "路由表错误",
    );
  const rects = {};
  for (const key of ["metric0", "metric1", "metric2", "metric3", "row0", "row1", "alias"])
    rects[key] = byId(key);
  for (const [key, name] of Object.entries({
    theme: "切换明暗主题",
    send: "发送测试",
    export: "导出",
    protocol: "筛选协议",
    status: "筛选状态",
    follow: base.following ? "暂停" : "跟随",
    resolve: "预览路由",
    detail: "明细",
    engine: "TypeScript",
    go: "切到 Go",
  }))
    rects[key] = find(name, "Button") ?? find(name, "ComboBox");
  const main = byId("requests"),
    plot = byId("plot"),
    first = rects.row0,
    search = byId("search");
  if (main) {
    rects.rail = [0, 0, main[0], height];
    rects.top = [main[0], 0, main[2], main[1]];
    rects.title = tree.find(
      (e) => e.role === "Text" && e.rect[1] > main[1] && e.rect[3] > 25 * scale,
    )?.rect;
  }
  const fifteen = find("15 分钟"),
    hour = find("1 小时");
  if (fifteen && hour)
    rects.period = [
      fifteen[0] - 3 * scale,
      fifteen[1] - 3 * scale,
      hour[0] + hour[2] - fifteen[0] + 6 * scale,
      hour[3] + 6 * scale,
    ];
  if (first && search && rects.follow) {
    let x = search[0] - 30 * scale;
    rects.filters = [x, rects.follow[1], rects.follow[0] + rects.follow[2] - x, rects.follow[3]];
    const header = find("状态 / 时间");
    if (header)
      rects.columns = [
        first[0],
        Math.round(2 * header[1] + header[3] - first[1]),
        first[2],
        Math.round(2 * first[1] - 2 * header[1] - header[3]),
      ];
    for (const [i, name] of [
      "状态 / 时间",
      "协议",
      "模型别名",
      "上游",
      "首段",
      "总耗时",
      "Tokens",
    ].entries()) {
      const c = find(name, "Text");
      if (c) rects["cell" + i] = [c[0], first[1], c[2], first[3]];
    }
  }
  if (s.regions.drawer) {
    const scroll = tree.find((e) => e.role === "Pane" && e.rect[1] > 0)?.rect;
    if (scroll) {
      rects.drawer = [scroll[0] - scale, 0, scroll[2] + scale, height];
      rects.heading = [scroll[0], 0, scroll[2], scroll[1]];
    }
  }
  if (s.regions.alias) {
    rects.route = tree.find((e) => e.name.startsWith("qoder-auto "))?.rect;
    if (rects.resolve && rects.alias)
      rects.preview = [
        rects.alias[0],
        rects.alias[1],
        rects.resolve[0] + rects.resolve[2] - rects.alias[0],
        rects.alias[3],
      ];
  }
  for (const key of Object.keys(base.boxes)) {
    if (byId(key)) rects[key] = byId(key);
  }
  if (plot && first)
    rects.plot = [
      plot[0] + 42 * scale,
      plot[1] + 10 * scale,
      first[2] - 42 * scale,
      plot[3] - 36 * scale,
    ];
  for (const [key, id] of Object.entries({
    address: "kv-服务地址",
    water: "water0",
    usage: "usage0",
    bar: "bar0",
  })) {
    if (byId(id)) rects[key] = byId(id);
  }
  if (s.regions.drawer) rects.route = byId("kv-模型路由");
  if (s.regions.modal) {
    const close = tree.find((e) => e.role === "Button" && e.name.startsWith("关闭"))?.rect;
    const heading = tree.find((e) => e.role === "Text" && e.name === "本地网关")?.rect;
    if (close && heading)
      rects.heading = [
        heading[0] - 21 * scale,
        close[1] - 18 * scale,
        close[0] + close[2] - heading[0] + 42 * scale,
        close[3] + 31 * scale,
      ];
  }
  return { issues, rects };
}

async function compare({ a, b, base, scale, rects, critical }) {
  const load = async (url) => {
    const img = new Image();
    img.src = "data:image/png;base64," + url;
    await img.decode();
    return img;
  };
  const [left, right] = await Promise.all([load(a), load(b)]);
  const w = left.width,
    h = left.height;
  const canvas = (width = w, height = h) =>
    Object.assign(document.createElement("canvas"), { width, height }).getContext("2d", {
      willReadFrequently: true,
    });
  const pair = canvas(w * 2);
  pair.drawImage(left, 0, 0);
  pair.drawImage(right, w, 0);
  const l = pair.getImageData(0, 0, w, h).data,
    r = pair.getImageData(w, 0, w, h).data;
  const heat = canvas(),
    over = canvas(),
    map = heat.createImageData(w, h),
    diff = new Uint8Array(w * h);
  let count = 0,
    nearEdge = 0,
    subpixel = 0;
  for (let i = 0; i < w * h; i++) {
    const j = i * 4,
      d = Math.max(...[0, 1, 2].map((k) => Math.abs(l[j + k] - r[j + k])));
    if (d > 24) {
      diff[i] = 1;
      count++;
      const chroma = (p) => Math.max(p[j], p[j + 1], p[j + 2]) - Math.min(p[j], p[j + 1], p[j + 2]);
      if (chroma(l) > 72 && chroma(r) <= 24) subpixel++;
      // 仅报告相邻高反差边缘的占比，不从原始计数中扣除。
      if (
        [j - 4, j + 4, j - w * 4, j + w * 4].some(
          (p) => Math.abs(l[p] - l[j]) > 36 || Math.abs(r[p] - r[j]) > 36,
        )
      )
        nearEdge++;
      map.data[j] = 255;
      map.data[j + 1] = Math.min(200, d);
      map.data[j + 2] = 32;
    } else for (let k = 0; k < 3; k++) map.data[j + k] = l[j + k] * 0.18;
    map.data[j + 3] = 255;
  }
  if (r.every((v, i) => i % 4 === 3 || v < 10)) throw Error("客户区黑屏");
  heat.putImageData(map, 0, 0);
  over.drawImage(left, 0, 0);
  over.globalAlpha = 0.5;
  over.drawImage(right, 0, 0);
  const pixel = (x, y) => {
    const j = (Math.floor(y) * w + Math.floor(x)) * 4;
    return r[j] * 65536 + r[j + 1] * 256 + r[j + 2];
  };
  const light = base.light;
  const bg = light ? 0xffffff : 0x131418;
  const regions = [];
  // 对 UIA 不暴露的色块在实窗同坐标查找边缘，不对图片做配准。
  function block(key, color, position = 0.5) {
    if (!base.boxes[key] || rects[key]) return;
    const [x, y, bw, bh] = base.boxes[key].rect.map((v) => v * scale);
    const cx = Math.round(x + bw * position),
      cy = Math.round(y + (key === "bar" ? bh / 2 : 11 * scale));
    let row = cy;
    while (row < cy + bh / 2 && pixel(cx, row) !== color) row++;
    if (pixel(cx, row) !== color) return;
    let x0 = cx,
      x1 = cx,
      y0 = row,
      y1 = row;
    while (x0 > 0 && pixel(x0 - 1, row) === color) x0--;
    while (x1 < w && pixel(x1, row) === color) x1++;
    while (y0 > 0 && pixel(cx, y0 - 1) === color) y0--;
    while (y1 < h && pixel(cx, y1) === color) y1++;
    rects[key] = [x0, y0, x1 - x0, y1 - y0];
  }
  block("note", light ? 0xf4f5f8 : 0x202127, 0.97);
  block("issue", light ? 0xfff0eb : 0x402728, 0.975);
  block("bar", light ? 0xf4f5f8 : 0x202127, 0.7);
  if (base.boxes.bar && rects.bar) {
    let [x, y, bw, bh] = rects.bar;
    while (x > 0 && [0x53baa2, 0x8072e5, 0xa696ff].includes(pixel(x - 1, y + bh / 2))) x--;
    rects.bar = [x, y, bw + rects.bar[0] - x, bh];
  }
  if (base.boxes.modal) {
    let x = Math.floor(w / 2),
      y = Math.floor(h / 2);
    const cols = [],
      rows = [];
    for (let i = 2; i < w - 2; i++) if (pixel(i, y) === bg) cols.push(i);
    for (let i = 2; i < h - 2; i++) if (pixel(x, i) === bg) rows.push(i);
    if (cols.length && rows.length)
      rects.modal = [
        cols[0] - 1,
        rows[0] - 1,
        cols.at(-1) - cols[0] + 3,
        rows.at(-1) - rows[0] + 3,
      ];
  }
  const mismatch = !base.boxes.drawer && !base.boxes.modal && pixel(w - 3, 5) !== bg;
  // 整行按钮在 UIA 中为单个元素。列轨道取共享表头，文字上下沿和数字右端从两张原图独立测量。
  function ink(data, [x, y, bw, bh]) {
    let left = w,
      right = -1,
      top = h,
      bottom = -1;
    for (let j = Math.max(0, Math.round(y) + 1); j < Math.min(h, Math.round(y + bh) - 1); j++)
      for (let i = Math.max(0, Math.round(x)); i < Math.min(w, Math.round(x + bw)); i++) {
        const k = (j * w + i) * 4;
        if (light ? data[k + 1] < 185 : data[k + 1] > 88) {
          left = Math.min(left, i);
          right = Math.max(right, i);
          top = Math.min(top, j);
          bottom = Math.max(bottom, j);
        }
      }
    return right < 0
      ? null
      : [left / scale, top / scale, (right - left + 1) / scale, (bottom - top + 1) / scale];
  }
  for (const [key, { rect }] of Object.entries(base.boxes)) {
    const [x, y, bw, bh] = rect.map((v) => Math.round(v * scale));
    let n = 0,
      pixels = 0;
    for (let j = Math.max(0, y); j < Math.min(y + bh, h); j++)
      for (let i = Math.max(0, x); i < Math.min(w, x + bw); i++) {
        n += diff[j * w + i];
        pixels++;
      }
    if (!pixels) continue;
    let actual = rects[key]?.map((n) => n / scale),
      expected = rect,
      method = "layout",
      inkDelta;
    if ((key.startsWith("cell") && actual) || (key === "model" && rects.route)) {
      const model = key === "model";
      const sourceRow = base.boxes[model ? "route" : "row0"].rect,
        targetRow = rects[model ? "route" : "row0"];
      // 两端使用相同的模型列搜索范围，避开相邻箭头。像素差异始终按完整原图计算。
      const pad = model ? 8 * scale : 0;
      const source = ink(l, [x - pad, sourceRow[1] * scale, bw + 2 * pad, sourceRow[3] * scale]);
      const native = ink(
        r,
        model ? [x - pad, targetRow[1], bw + 2 * pad, targetRow[3]] : rects[key],
      );
      if (source && native) {
        method = model ? "ink" : "column-xw/ink-yh";
        inkDelta = native.map((v, i) => v - source[i]);
        expected = model ? source : [rect[0], source[1], rect[2], source[3]];
        actual = model ? native : [actual[0], native[1], actual[2], native[3]];
      } else actual = undefined;
    }
    const delta = actual?.map((n, i) => +(n - expected[i]).toFixed(3));
    const max =
      delta &&
      Math.max(
        ...delta.map(Math.abs),
        Math.abs(delta[0] + delta[2]),
        Math.abs(delta[1] + delta[3]),
      );
    regions.push({
      key,
      rect,
      method,
      expected,
      actual,
      delta,
      inkDelta,
      max,
      critical: critical.includes(key),
      pixels,
      changed: n,
      rate: n / pixels,
    });
  }
  const png = (ctx) => ctx.canvas.toDataURL().split(",")[1];
  const top = regions
    .filter((v) => v.critical)
    .sort((a, b) => b.rate - a.rate)
    .slice(0, 3);
  const zoom = canvas(960, 3 * 180);
  zoom.imageSmoothingEnabled = false;
  for (const [i, region] of top.entries()) {
    const [x, y, bw, bh] = region.rect.map((v) => Math.round(v * scale));
    let best = 0,
      sx = x,
      sy = y;
    for (let j = y; j < y + bh; j += 30)
      for (let k = x; k < x + bw; k += 55) {
        let n = 0;
        for (let a = j; a < Math.min(h, j + 60, y + bh); a++)
          for (let b = k; b < Math.min(w, k + 106, x + bw); b++) n += diff[a * w + b];
        if (n > best) {
          best = n;
          sx = k;
          sy = j;
        }
      }
    sx = Math.max(0, Math.min(w - 106, sx));
    sy = Math.max(0, Math.min(h - 60, sy));
    region.zoom = [sx, sy, 106, 60];
    [left, right, heat.canvas].forEach((img, t) =>
      zoom.drawImage(img, sx, sy, 106, 60, t * 320, i * 180, 318, 180),
    );
  }
  return {
    images: { pair: png(pair), overlay: png(over), heat: png(heat), zoom: png(zoom) },
    regions,
    changed: count,
    pixels: w * h,
    rate: count / (w * h),
    nearEdge,
    subpixel,
    mismatch,
  };
}

async function main() {
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await browser.newPage();
    for (const width of [1366, 1102, 800])
      for (const s of scenes.filter((s) => s.sizes.includes(width))) {
        const tag = width + "-" + s.id,
          src = ref + "/" + tag,
          dst = dir + "/" + tag;
        try {
          const meta = read(dir + "/" + width + "-window"),
            base = read(src),
            tree = read(dst),
            scale = meta.dpi / 96;
          const [w, h] = meta.size;
          assert.equal(base.dpr, scale, "DPI 不匹配");
          const image = (p) => {
            const file = fs.readFileSync(p + ".png");
            assert.deepEqual([file.readUInt32BE(16), file.readUInt32BE(20)], meta.size);
            return file.toString("base64");
          };
          const { issues, rects } = inspect(s, base, tree, scale, w, h);
          const { images, ...metrics } = await page.evaluate(compare, {
            a: image(src),
            b: image(dst),
            base,
            scale,
            rects,
            critical: s.critical,
          });
          if (metrics.mismatch) issues.push("主题不符");
          const critical = metrics.regions.filter((x) => x.critical);
          const max = Math.max(...metrics.regions.map((v) => v.max ?? 0));
          const worst = critical.sort((a, b) => b.rate - a.rate)[0];
          const missing = critical.filter((v) => !v.delta).map((v) => v.key);
          const row = {
            tag,
            title: s.title,
            ...metrics,
            issues,
            max,
            worst: worst.key,
            local: worst.rate,
            missing,
            pass:
              !issues.length &&
              !missing.length &&
              max <= 4 &&
              metrics.rate <= 0.01 &&
              worst.rate <= 0.03,
          };
          fs.copyFileSync(src + ".png", dst + "-html.png");
          for (const [name, data] of Object.entries(images))
            fs.writeFileSync(dst + "-" + name + ".png", Buffer.from(data, "base64"));
          fs.writeFileSync(dst + "-metrics.json", JSON.stringify(row, null, 2));
          result.push(row);
          console.log(
            tag,
            pct(row.rate),
            row.worst,
            pct(row.local),
            max,
            issues.join(" "),
            missing.join(","),
          );
        } catch (e) {
          result.push({ tag, title: s.title, issues: [e.message], pass: false });
          console.error(tag, e.message);
        }
      }
  } finally {
    await browser.close();
  }
  fs.writeFileSync(dir + "/results.json", JSON.stringify(result, null, 2));
  if (!result.every((v) => v.pass)) process.exitCode = 1;
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 2;
});
