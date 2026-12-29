import { control } from "../console.mjs";
import { setTimeout as wait } from "node:timers/promises";
const c = await control();
try {
  const start = await c.act({ action: "start" });
  let verify = await c.act({ action: "verify" });
  for (let n = 0; verify.counts?.active && n < 100; n++) {
    await wait(10);
    verify = await c.act({ action: "read" });
  }
  const stop = await c.act({ action: "stop" });
  console.log(JSON.stringify({ start, verify, stop }));
} finally {
  await c.close();
}
