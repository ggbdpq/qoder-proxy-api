import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { loadCloudFixture } from "./helpers/fakeCloud.ts";

for (const mode of ["三路完成", "CLI 失败", "Cloud 流中失败"]) {
  test(`demo: ${mode}后退出并释放端口`, async () => {
    const script = new URL("../scripts/demo.ts", import.meta.url);
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      const send = fetch;
      globalThis.fetch = (url, opts) => {
        if (${mode === "Cloud 流中失败"} && String(url).includes("/events/stream")) {
          return new Response(${JSON.stringify(loadCloudFixture("error.sse"))});
        }
        if (${mode === "CLI 失败"} && String(url).endsWith("/v1/responses")) {
          opts.body = JSON.stringify({...JSON.parse(opts.body), input:"exit3"});
        }
        return send(url, opts);
      };
      await import("${script}");
    `,
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    const { stdout, stderr, status } = result;
    assert.ifError(result.error);
    const port = Number(stdout.match(/127\.0\.0\.1:(\d+)/)?.[1]);
    assert.ok(port, stderr);
    await using probe = createServer().listen(port, "127.0.0.1");
    await once(probe, "listening");
    if (mode !== "三路完成") {
      assert.match(stdout, mode === "CLI 失败" ? /HTTP 500/ : /event: error/);
      assert.doesNotMatch(stdout, /全部走通/);
      assert.equal(status, 1, stderr);
    } else {
      assert.equal(status, 0, stderr);
      assert.equal(stdout.match(/HTTP 200 text\/event-stream/g)?.length, 3);
      assert.match(
        stdout,
        /"finish_reason":"stop".*?data: \[DONE\].*?"type":"response.completed".*?data: \[DONE\].*?event: message_stop/s,
      );
      assert.match(stdout, /全部走通/);
    }
  });
}
