import { configDefaults, defineConfig } from "vitest/config";
import { pauseTolerantLimits } from "../../scripts/ci/pause-tolerant-limits.mjs";

export default defineConfig({
  plugins: pauseTolerantLimits(),
  test: {
    // tsc emits test copies into dist. Run the authored suites only.
    exclude: [...configDefaults.exclude, "**/dist/**"],
  },
});
