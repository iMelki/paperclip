// Build the Rust programs that some server suites need, before the suites start.
//
//   node scripts/ci/build-runner-test-programs.mjs [-- --group general-server --shard-index 0 --shard-count 10]
//
// These suites build the Runner themselves, so that they never test an old one.
// On a fresh checkout that is a whole Rust build, with a compiler per CPU, beside
// the other suites: over 3 GB of memory more, and a time limit that counts while it
// runs. Built here first, in a step of its own, the suites find nothing left to do.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// Rust takes its pinned version from the folder that it runs in.
const runnerRoot = path.join(repoRoot, "packages/paperclip-runner/runner");
const daemon = ["--bin", "paperclip-runnerd"];
const daemonAndProvider = [...daemon, "--bin", "fake-codex-app-server"];

/** What each suite builds. The test beside this file finds a suite that is missing here. */
export const SUITE_BUILDS = {
  "server/src/__tests__/dot-runner.test.ts": daemon,
  "server/src/services/native-runtime/native-codex-runner.integration.test.ts": daemonAndProvider,
  "server/src/services/native-runtime/native-ingress-bootstrap-retry-opencode.integration.test.ts": daemonAndProvider,
  "server/src/services/native-runtime/native-ingress-bootstrap-retry.integration.test.ts": daemonAndProvider,
  "server/src/services/native-runtime/native-usage-delivery.integration.test.ts": ["--example", "recovery-fixture"],
  "server/src/services/native-runtime/plugin-runner-probe.test.ts": daemonAndProvider,
};

/** The different builds that these suites need. Each stays apart, because one build of all would not match. */
export function buildsFor(suites) {
  const builds = new Map();
  for (const suite of suites) {
    const target = SUITE_BUILDS[suite];
    if (target) builds.set(target.join(" "), target);
  }
  return [...builds.values()];
}

/** The server suites that run-vitest-stable.mjs picks for these arguments. */
export function selectedSuites(args) {
  const plan = JSON.parse(execFileSync(process.execPath, ["scripts/run-vitest-stable.mjs", "--mode", "general", ...args, "--dry-run"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  return plan.selectedGeneralServerSuites ?? [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const builds = buildsFor(selectedSuites(process.argv.slice(2).filter((arg) => arg !== "--")));
  if (builds.length === 0) console.log("[runner-programs] No suite here needs a Rust program.");
  for (const target of builds) {
    execFileSync("cargo", ["build", "--release", "--locked", "-p", "paperclip-runner-core", ...target], { cwd: runnerRoot, stdio: "inherit" });
  }
}
