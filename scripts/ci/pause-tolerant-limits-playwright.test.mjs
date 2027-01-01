import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { pauseTolerantPlaywrightOptions } from "./pause-tolerant-limits-playwright.mjs";
import { pauseAllowanceEnvName } from "./test-time-limit.mjs";

test("exists only where CI names an allowance, and the browser tests' config uses it", () => {
  assert.deepEqual(pauseTolerantPlaywrightOptions({}), {});
  const options = pauseTolerantPlaywrightOptions({ [pauseAllowanceEnvName]: "120000" });
  const [[plugin, pluginOptions]] = options["@playwright/test"].babelPlugins;
  assert.ok(existsSync(plugin), plugin);
  assert.deepEqual(pluginOptions, { allowanceMs: 120_000 });
  const config = readFileSync(new URL("../../tests/e2e/playwright.config.ts", import.meta.url), "utf8");
  assert.match(config, /^ {2}\.\.\.pauseTolerantPlaywrightOptions\(\),$/m);
});

test("Playwright still reads the plugin from that place in a config", () => {
  // If a later version stops doing that, the limits would silently be the short ones again.
  const requireFromPlaywright = createRequire(createRequire(import.meta.url).resolve("@playwright/test/package.json"));
  const playwright = path.dirname(requireFromPlaywright.resolve("playwright/package.json"));
  assert.match(readFileSync(path.join(playwright, "lib/common/index.js"), "utf8"), /\["@playwright\/test"\]\?\.babelPlugins/);
});
