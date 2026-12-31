import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { pauseAllowanceEnvName, testTimeLimit } from "./test-time-limit.mjs";

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

test("adds the time that CI allows for a pause, and nothing elsewhere", () => {
  assert.equal(testTimeLimit(90_000, {}), 90_000);
  assert.equal(testTimeLimit(90_000, { [pauseAllowanceEnvName]: " " }), 90_000);
  assert.equal(testTimeLimit(90_000, { [pauseAllowanceEnvName]: "120000" }), 210_000);
  for (const wrong of ["two minutes", "-1", "1.5"]) {
    assert.throws(() => testTimeLimit(90_000, { [pauseAllowanceEnvName]: wrong }), /non-negative integer/);
  }
});

test("the pull request workflow allows longer than the usual pause, and the test projects use it", () => {
  const allowance = Number(read(".github/workflows/pr.yml").match(new RegExp(`^  ${pauseAllowanceEnvName}: "(\\d+)"$`, "m"))?.[1]);
  assert.ok(allowance > 90_000, String(allowance));
  for (const config of ["server/vitest.config.ts", "packages/paperclip-runner/vitest.config.ts"]) {
    const text = read(config);
    assert.match(text, /testTimeout: testTimeLimit\(/, config);
    assert.match(text, /hookTimeout: testTimeLimit\(/, config);
  }
});
