import { configDefaults, defineConfig } from "vitest/config";
import { pauseTolerantLimits } from "../../scripts/ci/pause-tolerant-limits.mjs";
import { testTimeLimit } from "../../scripts/ci/test-time-limit.mjs";

export default defineConfig({
  plugins: pauseTolerantLimits(),
  test: {
    environment: "node",
    // Embedded teardown includes a bounded graceful stop followed by Windows
    // process identity checks and tree termination; together these exceed 10s.
    hookTimeout: testTimeLimit(30_000),
    teardownTimeout: 30_000,
    // tsc emits test copies into dist. Run authored suites only, including the
    // maintenance scripts, while preserving Vitest's default exclusions.
    include: ["src", "scripts"].flatMap((root) =>
      configDefaults.include.map((pattern) => `${root}/${pattern}`),
    ),
    exclude: [...configDefaults.exclude, "**/dist/**"],
  },
});
