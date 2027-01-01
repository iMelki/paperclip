import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const requireHere = createRequire(import.meta.url);
const requireFromPlaywright = createRequire(requireHere.resolve("@playwright/test/package.json"));
const playwright = path.dirname(requireFromPlaywright.resolve("playwright/package.json"));
const plugin = fileURLToPath(new URL("./pause-tolerant-limits-babel.cjs", import.meta.url));

/** The code as Playwright itself loads it, without line breaks. */
function load(code) {
  const { babelTransform } = requireHere(path.join(playwright, "lib/transform/babelBundle.js"));
  const loaded = babelTransform(code, "/repo/a.spec.ts", true, [[plugin, { allowanceMs: 120_000 }]], [], playwright).code;
  return loaded.replace(/\s+/g, " ").split(" //#")[0].trim();
}

test("adds the allowance to the limits that a browser test states itself", () => {
  for (const [before, after] of [
    ["test.setTimeout(120_000);", "test.setTimeout(240000);"],
    ["expect(a).toBeVisible({ timeout: 30_000 });", "expect(a).toBeVisible({ timeout: 150000 });"],
    ["expect.poll(read, { timeout: 60_000, intervals: [100] });", "expect.poll(read, { timeout: 180000, intervals: [100] });"],
    ["page.waitForURL(url, { timeout: 5_000 });", "page.waitForURL(url, { timeout: 125000 });"],
  ]) assert.equal(load(before), after);
});

test("leaves every other number alone", () => {
  for (const code of ["setTimeout(run, 60000);", "page.setTimeout(60000);", "send({ timeout: 60000 });", "expect(a).toBeVisible({ timeout: 250 });"]) {
    assert.equal(load(code), code);
  }
});
