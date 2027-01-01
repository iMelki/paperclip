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

test("the steps that run these tests allow longer than the usual pause, and the test projects use it", () => {
  const steps = read(".github/workflows/pr.yml").split(/^ {6}- name: /m);
  for (const command of ["pnpm test:run:general", "pnpm test:run:serialized", "paperclip-runner check:all", "pnpm run test:e2e $specs"]) {
    const step = steps.find((text) => text.includes(command));
    const allowance = Number(step?.match(new RegExp(`^ {10}${pauseAllowanceEnvName}: "(\\d+)"$`, "m"))?.[1]);
    assert.ok(allowance > 90_000, `${command}: ${allowance}`);
  }
  for (const config of ["server/vitest.config.ts", "packages/paperclip-runner/vitest.config.ts"]) {
    const text = read(config);
    assert.match(text, /testTimeout: testTimeLimit\(/, config);
    assert.match(text, /hookTimeout: testTimeLimit\(/, config);
  }
  assert.match(read("packages/db/vitest.config.ts"), /hookTimeout: testTimeLimit\(/);
  const browserTests = read("tests/e2e/playwright.config.ts");
  assert.match(browserTests, /^ {2}timeout: testTimeLimit\(/m);
  assert.match(browserTests, /expect: \{ timeout: testTimeLimit\(/);
  // The suites' own script passes limits that win over those in a config.
  const runner = read("scripts/run-vitest-stable.mjs");
  for (const option of ["testTimeout", "hookTimeout"]) {
    const limits = [...runner.matchAll(new RegExp(`--${option}=(.*)`, "g"))].map((match) => match[1]);
    assert.ok(limits.length > 0 && limits.every((limit) => limit.startsWith("${testTimeLimit(")), `${option}: ${limits}`);
  }
});
