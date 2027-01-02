import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildsFor, selectedSuites, SUITE_BUILDS } from "./build-runner-test-programs.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => readFileSync(path.join(repoRoot, file), "utf8");
const files = readdirSync(path.join(repoRoot, "server/src"), { recursive: true })
  .filter((file) => file.endsWith(".ts"))
  .map((file) => `server/src/${file.replaceAll("\\", "/")}`);
const buildsRust = (text) => /execFile(?:Sync)?\(\s*"cargo",\s*\[\s*"build"/.test(text);

test("knows every server suite that builds a Rust program", () => {
  const helpers = files.filter((file) => !file.endsWith(".test.ts") && buildsRust(read(file)));
  const found = files.filter((file) => file.endsWith(".test.ts")).filter((file) => {
    const text = read(file);
    return buildsRust(text) || helpers.some((helper) => text.includes(`/${path.basename(helper, ".ts")}.js"`));
  });
  assert.deepEqual(found.sort(), Object.keys(SUITE_BUILDS).sort());

  // Building something else here would leave the suite with its own build to do.
  for (const [suite, target] of Object.entries(SUITE_BUILDS)) {
    const text = [suite, ...helpers.filter((helper) => read(suite).includes(`/${path.basename(helper, ".ts")}.js"`))].map(read).join("\n");
    const call = text.slice(text.search(/execFile(?:Sync)?\(\s*"cargo"/)).split(");", 1)[0];
    const named = [...call.matchAll(/"(--bin|--example)",\s*"([^"]+)"/g)].flatMap((match) => [match[1], match[2]]);
    assert.deepEqual(named, target, suite);
    assert.match(call, /"--release"/, suite);
  }
});

test("builds each different set once, and nothing for other suites", () => {
  const daemon = "server/src/__tests__/dot-runner.test.ts";
  const both = "server/src/services/native-runtime/plugin-runner-probe.test.ts";
  const same = "server/src/services/native-runtime/native-codex-runner.integration.test.ts";
  assert.deepEqual(buildsFor(["server/src/__tests__/health.test.ts"]), []);
  assert.deepEqual(buildsFor([both, daemon, same]), [SUITE_BUILDS[both], SUITE_BUILDS[daemon]]);
});

test("asks the test runner which suites a part of the server group has", () => {
  const parts = Array.from({ length: 10 }, (_, index) => selectedSuites(["--group", "general-server", "--shard-index", String(index), "--shard-count", "10"]));
  assert.deepEqual(parts.flat().filter((suite) => suite in SUITE_BUILDS).sort(), Object.keys(SUITE_BUILDS).sort());
  assert.deepEqual(selectedSuites(["--group", "general-workspaces-b"]), []);
});

test("runs before the server suites on GitHub, for the same part", () => {
  const workflow = read(".github/workflows/pr.yml");
  const step = workflow.indexOf("node scripts/ci/build-runner-test-programs.mjs --group '${{ matrix.group }}' --shard-index ${{ matrix.shard_index }} --shard-count ${{ matrix.shard_count }}");
  assert.ok(step > 0 && step < workflow.indexOf("- name: Run grouped general test suites"));
});
