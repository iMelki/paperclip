import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_MEMORY_MB, SUITE_MEMORY_MB, suiteMemoryOption } from "./serialized-suite-memory.mjs";

const root = new URL("../../", import.meta.url);

test("gives a suite the usual limit, or its own larger one", () => {
  assert.equal(suiteMemoryOption("server/src/__tests__/some-routes.test.ts"), `--max-old-space-size=${DEFAULT_MEMORY_MB}`);
  assert.equal(suiteMemoryOption("server/src/__tests__/routines-e2e.test.ts"), "--max-old-space-size=4096");
});

test("lists only suites that exist and need more than usual", () => {
  for (const [file, memory] of Object.entries(SUITE_MEMORY_MB)) {
    assert.ok(existsSync(fileURLToPath(new URL(file, root))), file);
    assert.ok(memory > DEFAULT_MEMORY_MB, file);
  }
});

test("the serialized lane passes the limit to every suite", () => {
  const runner = readFileSync(new URL("scripts/run-vitest-stable.mjs", root), "utf8");
  const lane = runner.slice(runner.indexOf("function runSerializedSuites("));
  assert.match(lane.slice(0, lane.indexOf("\n}\n")), /nodeOptions: suiteMemoryOption\(repoPath\)/);
});

test("the serialized lane loads the server once before the suites", () => {
  const runner = readFileSync(new URL("scripts/run-vitest-stable.mjs", root), "utf8");
  const file = runner.match(/const serverLoadTest = "([^"]+)"/)?.[1];
  assert.ok(existsSync(fileURLToPath(new URL(file, root))), file);
  assert.match(runner, /if \(repoPaths\.length > 0\) repoPaths\.unshift\(serverLoadTest\);/);
  assert.match(runner, /"--fsModuleCache=true"/);
});
