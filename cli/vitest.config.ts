import { defineConfig } from "vitest/config";
import { pauseTolerantLimits } from "../scripts/ci/pause-tolerant-limits.mjs";
import { testTimeLimit } from "../scripts/ci/test-time-limit.mjs";

export default defineConfig({
  plugins: pauseTolerantLimits(),
  test: {
    environment: "node",
    hookTimeout: testTimeLimit(30_000),
    teardownTimeout: 30_000,
  },
});
