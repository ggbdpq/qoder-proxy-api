import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("架构检查识别各种裸导入与声明，忽略注释", (t) => {
  const root = mkdtempSync(join(import.meta.dirname, "../.architecture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "src/server"), { recursive: true });
  for (const f of ["server", "http", "sse"]) writeFileSync(join(root, "src/server", f + ".ts"), "");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ type: "module", dependencies: { declared: "1" } }),
  );
  const script = "scripts/architectureCheck.ts";
  copyFileSync(join(import.meta.dirname, "..", script), join(root, script));
  const imports = [
    'import "side"',
    'export * from "reexport"',
    'import /* comment */ ("dynamic")',
    "import(`literal`)",
    '// import "ignored"',
  ];
  writeFileSync(join(root, "src/input.ts"), imports.join(";\n"));
  const result = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  for (const name of ["declared", "side", "reexport", "dynamic", "literal"])
    assert.ok(result.stdout.includes(name), result.stdout);
  assert.doesNotMatch(result.stdout, /ignored/);
});
