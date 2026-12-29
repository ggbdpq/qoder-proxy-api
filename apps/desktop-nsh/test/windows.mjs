import { control, serve } from "../console.mjs";
import { launch, goExe } from "../host.mjs";
import { request, paths } from "../offline.mjs";

// 仅实窗测试入口依次制造在途、目标缺失、重绑失败，之后走正常切换。
let round = 0,
  port;
const session = await control(async (engine, target, upstream) => {
  if (engine === "go" && round === 2)
    return launch(engine, target, upstream, { binary: goExe + ".missing" });
  if (engine === "go" && round === 3 && target) throw Error("bind");
  return launch(engine, target, upstream);
});
await serve({
  close: session.close,
  async act(command) {
    const block = command.action === "switch" && ++round === 1;
    const held = block ? await request(port, paths[0], true, "slow") : null;
    try {
      const page = await session.act(command);
      if (command.action === "start") port = page.port;
      if (page.port && page.port !== port) throw Error("port changed");
      return page;
    } finally {
      await held?.body.cancel();
    }
  },
});
