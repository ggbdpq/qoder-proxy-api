import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("初始化可重复运行，保留已有配置和密钥，异常列表不能触发创建", () => {
  const cwd = mkdtempSync(join(tmpdir(), "qoder-setup-"));
  const file = join(cwd, ".env");
  const script = new URL("../scripts/setupCloudAgents.ts", import.meta.url);
  const run = (list: unknown) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    globalThis.fetch = async (url, init) => {
      if (init.method === 'POST') throw Error('unexpected creation');
      return new Response(JSON.stringify({ data: ${JSON.stringify(list)} }));
    };
    await import('${script}');
  `,
      ],
      { cwd, env: { QODER_ACCESS_TOKEN: "fake" }, encoding: "utf8" },
    );
  try {
    for (const key of ["abc", "test-key-1234567"]) {
      const original = "# keep\nPORT=9070\nPROXY_API_KEY=" + key + "\nEXTRA=1\n";
      writeFileSync(file, original);
      const bad = run(null);
      assert.notEqual(bad.status, 0);
      assert.doesNotMatch(bad.stderr, /unexpected creation/);
      assert.equal(readFileSync(file, "utf8"), original);
      let previous;
      for (let i = 0; i < 2; i++) {
        const res = run([{ id: "demo" }]);
        assert.equal(res.status, 0, res.stderr);
        assert.ok(!res.stdout.includes(key));
        const content = readFileSync(file, "utf8");
        assert.ok(content.startsWith(original));
        assert.match(content, /^QODER_AGENT_ID=demo$/m);
        if (previous) assert.equal(content, previous);
        previous = content;
      }
    }
  } finally {
    rmSync(cwd, { recursive: true });
  }
});
