const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const scenes = require("./scenes.cjs");
const [path, dir, dpi] = process.argv.slice(2);
const save = (name, data) => {
  const file = dir + "/" + name + ".json";
  if (fs.existsSync(file)) assert.deepEqual(JSON.parse(fs.readFileSync(file)), data);
  else fs.writeFileSync(file, JSON.stringify(data, null, 2), { flag: "wx" });
};
const time = 1798526400000;

async function main() {
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    save("scenes", scenes);
    for (const [width, height] of [
      [1366, 900],
      [1102, 812],
      [800, 720],
    ]) {
      const page = await browser.newPage({
        viewport: { width, height },
        deviceScaleFactor: Number(dpi) / 96,
        reducedMotion: "reduce",
        locale: "zh-CN",
      });
      page.setDefaultTimeout(4500);
      await page.route(/^https?:/, (route) => route.abort());
      await page.addInitScript((t) => {
        Date.now = () => t;
      }, time);
      await page.goto(pathToFileURL(path).href);
      await page.evaluate(() => document.fonts.ready);
      const sample = await page.evaluate(() => ({
        logs,
        aliases,
        nets,
        models,
        seed,
        summary: summary(logs),
      }));
      assert.deepEqual(sample.summary, [2167, 98.25, 219, 1378]);
      if (width === 1366) save("sample", sample);
      const click = (sel) => page.locator(sel).first().click();
      for (const s of scenes.filter((s) => s.sizes.includes(width))) {
        const existing = dir + "/" + width + "-" + s.id + ".png";
        if (width !== 1366 && s.id === "routes") await page.keyboard.press("Escape");
        for (const label of s.steps) {
          const metric = ["请求总数", "成功率", "首段 P95", "总耗时 P95"].indexOf(label);
          if (metric >= 0) await page.locator(".kpi").nth(metric).click();
          else if (label === "失败筛选") await page.selectOption("#state", "err");
          else if (label === "协议叠加") await page.selectOption("#proto", "2");
          else if (["返回列表", "关闭"].includes(label)) await page.keyboard.press("Escape");
          else if (label === "第二行") await page.locator("button.trow").nth(1).click();
          else if (label === "暂停" || label === "跟随") {
            await click("#follow");
            await page.locator("#toast").waitFor({ state: "hidden" });
          } else if (label === "切换明暗主题") await click("[data-theme-icon]");
          else {
            if (width <= 900 && !(await page.locator(".rail").isVisible()))
              await click(".openrail");
            if (label === "网关管理") await click(".service");
            else await page.locator(".railbody .nav").filter({ hasText: label }).first().click();
          }
        }
        await page.mouse.move(width - 3, 3);
        await page.evaluate(async () => {
          await Promise.all(document.getAnimations().map((a) => a.finished));
          await document.fonts.ready;
        });
        const state = await page.evaluate(({ regions }) => {
          const boxes = {};
          for (const [key, selector] of Object.entries(regions)) {
            const e = document.querySelector(selector);
            if (!e || !e.getClientRects().length) continue;
            const { x, y, width, height } = e.getBoundingClientRect(),
              c = getComputedStyle(e);
            const r = document.createRange();
            r.selectNodeContents(e);
            boxes[key] = {
              rect: [x, y, width, height],
              font: c.fontFamily,
              size: c.fontSize,
              weight: c.fontWeight,
              lineHeight: c.lineHeight,
              color: c.color,
              background: c.backgroundColor,
              lines: [...new Set([...r.getClientRects()].map((x) => x.top))],
              scroll: [e.scrollWidth, e.scrollHeight],
            };
          }
          return {
            boxes,
            light: !root.classList.contains("dark"),
            view,
            provider,
            engine: selectedEngine,
            filter,
            protocolFilter,
            following,
            scope,
            metric,
            shift,
            focus: document.activeElement.tagName,
            scroll: [...document.querySelectorAll(".scroller,dialog")].map((x) => x.scrollTop),
            text: document.body.innerText,
            count: document.querySelector("#count")?.innerText,
            ids: [...document.querySelectorAll("button.trow")].map((e) => e.title.split(" ")[1]),
            values: [...document.querySelectorAll(".kval")].map((e) => e.firstChild.nodeValue),
            dpr: devicePixelRatio,
          };
        }, s);
        assert.equal(state.light, s.id.startsWith("light"));
        assert.equal(state.scope, 60);
        assert.equal(state.dpr, Number(dpi) / 96);
        assert.equal(state.following, s.id !== "paused");
        for (const key of s.critical) assert.ok(state.boxes[key], s.id + " 缺少原型区域 " + key);
        if (s.trace)
          assert.ok(
            state.ids.length &&
              state.values.length === 4 &&
              state.metric === Math.max(0, ["dark", "success", "first", "elapsed"].indexOf(s.id)),
          );
        const shot = () => page.screenshot({ animations: "disabled", caret: "hide", type: "png" });
        let a = await shot(),
          b;
        for (let n = 0; n < 12; n++) {
          await page.waitForTimeout(90);
          b = await shot();
          if (a.equals(b)) break;
          a = b;
          b = null;
        }
        assert.ok(b, "HTML 未稳定 " + s.id);
        const tag = width + "-" + s.id;
        if (fs.existsSync(existing)) assert.ok(fs.readFileSync(existing).equals(b), "基准发生变化");
        else fs.writeFileSync(existing, b, { flag: "wx" });
        save(tag, state);
      }
      await page.close();
      console.log(width, "基准已锁定");
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
