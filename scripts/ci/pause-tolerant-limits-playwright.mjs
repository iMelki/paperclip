// Gives a Playwright config the plugin that makes room for a pause of the CI
// machine in the time limits which the browser tests state themselves.
import { fileURLToPath } from "node:url";

import { testTimeLimit } from "./test-time-limit.mjs";

const plugin = fileURLToPath(new URL("./pause-tolerant-limits-babel.cjs", import.meta.url));

/** For a Playwright config: nothing at all where CI names no allowance. */
export function pauseTolerantPlaywrightOptions(env = process.env) {
  const allowanceMs = testTimeLimit(0, env);
  if (allowanceMs === 0) return {};
  return { "@playwright/test": { babelPlugins: [[plugin, { allowanceMs }]] } };
}
