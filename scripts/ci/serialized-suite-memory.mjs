// How far the test worker of a serialized server suite may let its memory grow.
//
// Most of these suites reload the server for every test. Node leaves the old
// copies in memory for as long as it is allowed to grow, about 2.8 GB for one of
// them, though 1.3 GB is enough. They run one after another on a machine that has
// other work too, so each gets a limit that fits what it keeps.
export const DEFAULT_MEMORY_MB = 1536;

// Suites that really hold more than that at once. Measured with a forced
// collection: 2.0 GB for the first, 2.45 GB for the second.
export const SUITE_MEMORY_MB = {
  "server/src/__tests__/agent-adapter-validation-routes.test.ts": 3072,
  "server/src/__tests__/routines-e2e.test.ts": 4096,
};

/** The Node option that sets the suite's limit. A later one wins over an earlier one. */
export function suiteMemoryOption(repoPath) {
  return `--max-old-space-size=${SUITE_MEMORY_MB[repoPath] ?? DEFAULT_MEMORY_MB}`;
}
