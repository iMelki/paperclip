import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import { addPauseAllowance, pauseTolerantLimits } from "./pause-tolerant-limits.mjs";
import { pauseAllowanceEnvName } from "./test-time-limit.mjs";

// The parser that vite gives to a plugin as `this.parse`.
const requireFromServer = createRequire(new URL("../../server/package.json", import.meta.url));
const requireFromVitest = createRequire(requireFromServer.resolve("vitest/package.json"));
const { parseAst } = await import(requireFromVitest.resolve("vite"));
const longer = (code) => addPauseAllowance(code, parseAst(code), 120_000);

test("adds the allowance to the limit that a test, hook or wait states itself", () => {
  for (const [before, after] of [
    ["beforeEach(async () => {}, 60_000);", "beforeEach(async () => {}, 180000);"],
    ["afterAll(function () {}, 6e4);", "afterAll(function () {}, 180000);"],
    ["it('a', async () => {}, 30_000);", "it('a', async () => {}, 150000);"],
    ["it.each([1, 2])('a', async () => {}, 30_000);", "it.each([1, 2])('a', async () => {}, 150000);"],
    ["it.skipIf(win)('a', () => {}, 30_000);", "it.skipIf(win)('a', () => {}, 150000);"],
    ["itPosix('a', () => {}, 30_000);", "itPosix('a', () => {}, 150000);"],
    ["maintenanceTest.concurrent('a', () => {}, 30_000);", "maintenanceTest.concurrent('a', () => {}, 150000);"],
    ["realProcessIt('a', () => {}, 30_000);", "realProcessIt('a', () => {}, 150000);"],
    ["waitForCondition(() => true, 8_000, 50);", "waitForCondition(() => true, 128000, 50);"],
    ["it('a', { timeout: 30_000, retry: 1 }, () => {});", "it('a', { timeout: 150000, retry: 1 }, () => {});"],
    ["it('a', () => vi.waitFor(() => {}, { timeout: 5_000, interval: 50 }), 30_000);",
      "it('a', () => vi.waitFor(() => {}, { timeout: 125000, interval: 50 }), 150000);"],
    ["vi.waitFor(() => {}, 5_000);", "vi.waitFor(() => {}, 125000);"],
    ["expect.poll(() => 1, { timeout: 5_000 }).toBe(1);", "expect.poll(() => 1, { timeout: 125000 }).toBe(1);"],
  ]) assert.equal(longer(before), after);
});

test("adds it to a limit with a name, and passes options as they are", () => {
  const run = (limit) => new Function("it", "LIMIT", longer("it('a', () => {}, LIMIT);"))((...call) => { received = call[2]; }, limit);
  let received;
  run(60_000);
  assert.equal(received, 180_000);
  const options = { retry: 1 };
  run(options);
  assert.equal(received, options);
  run(undefined);
  assert.equal(received, undefined);
});

test("leaves every other number alone", () => {
  for (const code of [
    "setTimeout(() => {}, 60_000);",
    "vi.advanceTimersByTime(60_000);",
    "expect(value).toBe(60_000);",
    "it.each([60_000, 90_000]);",
    "it('a', () => { run({ timeout: 60_000 }); });",
    "it('a', () => {}, 0);",
    "it('a', () => {}, testTimeLimit(60_000));",
    "schedule(() => {}, 60_000);",
    "vi.setSystemTime(60_000);",
    "waitForCondition(() => true, 400, 50);",
    "waitForReal(() => {}, { timeout: 120 });",
    "vi.waitFor(() => {}, { timeout: 500 });",
    "expect(waitForReal(() => {}, { timeout: 8_000 })).rejects.toThrow();",
    "expect(() => vi.waitFor(() => {}, 8_000)).rejects.toThrow();",
    "vi.waitFor(() => {}, { timeout: 8_000 }).catch(() => {});",
  ]) assert.equal(longer(code), code);
});

test("exists only where CI names an allowance, and only changes test files", () => {
  assert.deepEqual(pauseTolerantLimits({}), []);
  const [plugin] = pauseTolerantLimits({ [pauseAllowanceEnvName]: "120000" });
  const transform = (id) => plugin.transform.call({ parse: parseAst }, "beforeEach(() => {}, 60_000);", id);
  for (const id of ["/repo/src/a.test.ts", "/repo/src/a.test.tsx?v=1", "/repo/src/__tests__/helpers/db.ts", "C:\\repo\\src\\__tests__\\db.ts"]) {
    assert.equal(transform(id)?.code, "beforeEach(() => {}, 180000);", id);
  }
  for (const id of ["/repo/src/a.ts", "/repo/node_modules/x/a.test.js"]) assert.equal(transform(id), null, id);
});

test("the test projects whose tests state limits of their own use it", () => {
  for (const project of ["server", "cli", "packages/db", "packages/adapter-utils", "packages/paperclip-runner"]) {
    const config = readFileSync(new URL(`../../${project}/vitest.config.ts`, import.meta.url), "utf8");
    assert.match(config, /plugins: pauseTolerantLimits\(\)/, project);
  }
});
