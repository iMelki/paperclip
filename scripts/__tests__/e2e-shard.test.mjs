import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { defaultSuiteWeight, loadShardDurations } from "../general-server-shard.mjs";
import {
  EFFECTIVE_PARALLEL_SPEEDUP,
  EFFECTIVE_PARALLEL_SPEEDUP_4W,
  IGNORED_SPECS,
  SERIAL_SPECS,
  isSerialE2eSpec,
  listE2eSpecs,
  partitionE2eShards,
  SERIAL_SLOWDOWN_2W,
  resolveEffectiveParallelSpeedup,
  resolveSerialSlowdown,
  selectE2eSpecsForPlan,
} from "../e2e-shard.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = path.join(repoRoot, "scripts", "e2e-shard.mjs");
const durationsManifest = path.join(repoRoot, "scripts", "e2e-shard-durations.json");
const playwrightConfig = path.join(repoRoot, "tests", "e2e", "playwright.config.ts");
const routingWorkflow = path.join(repoRoot, ".github", "workflows", "ci-routing.yml");

const ciTaskMatrixPath = path.join(repoRoot, ".github", "ci-task-matrix.json");
const SHARD_COUNT = JSON.parse(readFileSync(ciTaskMatrixPath, "utf8")).e2e_shards.length;
const TARGET_AWS_SHARD_COUNT = 16;
const TARGET_HOSTED_SHARD_COUNT = 4;

function runShard(args, ciPlan = "") {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot, encoding: "utf8", env: { ...process.env, CI_PLAN: ciPlan },
  });
  assert.equal(result.status, 0, `expected success for ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim().split(/\s+/).filter(Boolean);
}

function runStackScope(stack, prBaseRef) {
  const workflow = readFileSync(routingWorkflow, "utf8");
  const match = workflow.match(
    /      - name: Select PR CI scope[\s\S]*?        run: \|\n([\s\S]*?)(?=\n      - name:|$)/,
  );
  assert.ok(match, "routing workflow must define the PR CI scope script");
  const script = match[1]
    .split("\n")
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
  const scratch = mkdtempSync(path.join(tmpdir(), "paperclip-stack-scope-"));
  const output = path.join(scratch, "github-output");

  try {
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        PR_BASE_REF: prBaseRef,
        STACK_JSON: JSON.stringify(stack),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("the e2e shards form a complete, non-overlapping partition", () => {
  const specs = listE2eSpecs();
  assert.ok(specs.length > 0, "expected a non-empty e2e spec set");

  const shards = Array.from({ length: SHARD_COUNT }, (_, index) =>
    runShard(["--shard-index", String(index), "--shard-count", String(SHARD_COUNT)]),
  );

  const combined = shards.flat();
  assert.equal(combined.length, specs.length, "every spec must land on exactly one shard");
  assert.deepEqual([...combined].sort(), [...specs].sort());
  for (const shard of shards) {
    assert.ok(shard.length > 0, "no shard may be empty — Playwright fails a run with no matching specs");
  }
});

const planHead = "a".repeat(40);
const scopedPlan = (changed, overrides = {}) => JSON.stringify({
  version: 1, mode: "enabled", forceReason: null, changed,
  diff: { head: planHead }, ...overrides,
});

test("release onboarding is omitted for unrelated changes without removing other browser specs", () => {
  const files = listE2eSpecs();
  const ordinary = files.filter(file => file !== "tests/e2e/release-onboarding.spec.ts");
  for (const changed of [
    ["ui/src/pages/Costs.tsx"],
    ["ui/src/lib/onboarding-route.test.ts", "server/src/__tests__/onboarding-chat-route.test.ts"],
    ["ui/src/pages/Approvals.tsx", "doc/testing/onboarding-first-chat-test-drive.md"],
  ]) {
    assert.deepEqual(selectE2eSpecsForPlan(files, scopedPlan(changed), planHead), ordinary);
  }
});

test("release onboarding is retained for its flow, shared dependencies, and smoke fixtures", () => {
  const files = listE2eSpecs();
  for (const file of [
    "ui/src/components/OnboardingWizard.tsx", "ui/src/components/onboarding/FooterNav.tsx",
    "ui/src/lib/onboarding-route.ts", "ui/src/pages/AgentChat.tsx", "ui/src/pages/IssueDetail.tsx",
    "ui/src/components/ui/button.tsx", "ui/src/api/agents.ts", "ui/src/context/CompanyContext.tsx",
    "ui/src/index.css", "ui/src/pages/IssueDetail/history.ts",
    "ui/src/components/task-chat/TaskChatComposer.tsx",
    "ui/src/lib/new-agent-runtime-config.ts", "ui/src/components/ai-connections/AiConnectionField.tsx",
    "ui/src/hooks/useAgentChatEnabled.ts", "ui/src/lib/recent-agent-chats.ts",
    "server/src/routes/agents.ts", "server/src/services/onboarding-chat.ts",
    "server/src/services/costs.ts",
    "server/src/services/ai-api-key-test.ts", "server/src/services/agent-conversations.ts",
    "packages/shared/src/question-set.ts", "packages/db/src/schema/agents.ts",
    "tests/release-smoke/onboarding-scenario.ts", "tests/e2e/release-onboarding.spec.ts",
    "tests/e2e/start-e2e-server.ts", "tests/e2e/fixtures/ai-connection-provider.mjs",
  ]) {
    assert.deepEqual(selectE2eSpecsForPlan(files, scopedPlan([file]), planHead), files, file);
  }
  for (const changed of [
    ["ui/src/components/OnboardingWizard.tsx", "ui/src/components/SetupWizard.tsx"],
    ["ui/src/pages/Costs.tsx", "ui/src/lib/new-agent-runtime-config.ts"],
    ["ui/src/pages/Approvals.tsx", "ui/src/components/task-chat/TaskChatComposer.tsx"],
  ]) assert.deepEqual(selectE2eSpecsForPlan(files, scopedPlan(changed), planHead), files);
});

test("release onboarding remains in full, unavailable, malformed, or stale plans", () => {
  const files = listE2eSpecs();
  for (const serialized of [
    undefined, "", "{", "null", "[]", "{}",
    scopedPlan([]), scopedPlan([null]), scopedPlan(["../outside.ts"]),
    scopedPlan(["ui/src/pages/Costs.tsx"], { mode: "invalid" }),
    scopedPlan(["ui/src/pages/Costs.tsx"], { mode: "shadow" }),
    scopedPlan(["ui/src/pages/Costs.tsx"], { diff: null }),
    scopedPlan(["ui/src/pages/Costs.tsx"], { version: 2 }),
    scopedPlan(["ui/src/pages/Costs.tsx"], { mode: "full" }),
    scopedPlan(["ui/src/pages/Costs.tsx"], { forceReason: "Diff unavailable" }),
    scopedPlan(["ui/src/pages/Costs.tsx"], { diff: { head: "b".repeat(40) } }),
  ]) {
    assert.deepEqual(selectE2eSpecsForPlan(files, serialized, planHead), files);
  }
});

test("conditional onboarding selection keeps an exact CLI shard partition", () => {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0);
  const serialized = scopedPlan(["ui/src/pages/Costs.tsx"], { diff: { head: result.stdout.trim() } });
  const expected = listE2eSpecs().filter(file => file !== "tests/e2e/release-onboarding.spec.ts");
  const shards = Array.from({ length: TARGET_HOSTED_SHARD_COUNT }, (_, index) =>
    runShard(["--shard-index", String(index), "--shard-count", String(TARGET_HOSTED_SHARD_COUNT)], serialized));
  assert.deepEqual(shards.flat().sort(), expected);
  assert.ok(shards.every(shard => shard.length > 0));
});

test("the ignored spec list matches playwright.config.ts testIgnore", () => {
  const config = readFileSync(playwrightConfig, "utf8");
  const match = config.match(/testIgnore:\s*\[([^\]]*)\]/);
  assert.ok(match, "expected a testIgnore array in playwright.config.ts");
  const configured = [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
  assert.deepEqual([...configured].sort(), [...IGNORED_SPECS].sort());
});

test("the serial spec list matches playwright.config.ts SERIAL_SPECS and never mixes with parallel specs", () => {
  const config = readFileSync(playwrightConfig, "utf8");
  const match = config.match(/export const SERIAL_SPECS = \[([\s\S]*?)\];/);
  assert.ok(match, "expected a SERIAL_SPECS array in playwright.config.ts");
  const configured = [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
  assert.deepEqual([...configured].sort(), [...SERIAL_SPECS].sort());

  const specs = listE2eSpecs();
  const durations = loadShardDurations(durationsManifest);
  const shards = partitionE2eShards(specs, SHARD_COUNT, durations);
  assert.equal(shards.length, SHARD_COUNT);
  for (const shard of shards) {
    const serialCount = shard.files.filter(isSerialE2eSpec).length;
    assert.ok(
      serialCount === 0 || serialCount === shard.files.length,
      `shard must not mix serial and parallel specs: ${shard.files.join(", ")}`,
    );
  }
});

test("playwright.config.ts supports skipping the UI build when PAPERCLIP_E2E_SKIP_UI_BUILD=1 and uses unminified inline builds", () => {
  const config = readFileSync(playwrightConfig, "utf8");
  assert.match(config, /PAPERCLIP_E2E_SKIP_UI_BUILD/);
  assert.match(config, /ui-dist.*index\.html/);
  assert.match(config, /PAPERCLIP_E2E_BUILD_UI/);
  assert.match(config, /availableParallelism/);
});

test("start-e2e-server.ts boots disposable embedded Postgres without durable fsync and overlaps UI build", () => {
  const bootstrap = readFileSync(path.join(repoRoot, "tests", "e2e", "start-e2e-server.ts"), "utf8");
  assert.match(bootstrap, /--no-sync/);
  assert.match(bootstrap, /fsync = off/);
  assert.match(bootstrap, /synchronous_commit = off/);
  assert.match(bootstrap, /full_page_writes = off/);
  assert.match(bootstrap, /PAPERCLIP_E2E_BUILD_UI/);
  assert.match(bootstrap, /startParallelUiBuild/);
  assert.match(bootstrap, /"--minify",\s*"false"/);
  assert.match(bootstrap, /Promise\.all\(/);
});

test("resolveEffectiveParallelSpeedup matches Playwright worker scaling for 4-vCPU and 8-vCPU runners", () => {
  assert.equal(resolveEffectiveParallelSpeedup(2), 1);
  assert.equal(resolveEffectiveParallelSpeedup(4), EFFECTIVE_PARALLEL_SPEEDUP);
  assert.equal(resolveEffectiveParallelSpeedup(6), 2.55);
  assert.equal(resolveEffectiveParallelSpeedup(8), EFFECTIVE_PARALLEL_SPEEDUP_4W);
  assert.equal(resolveEffectiveParallelSpeedup(16), EFFECTIVE_PARALLEL_SPEEDUP_4W);
});

test("resolveSerialSlowdown only calibrates 2-worker (4-vCPU hosted) runners", () => {
  assert.equal(resolveSerialSlowdown(2), 1);
  assert.equal(resolveSerialSlowdown(4), SERIAL_SLOWDOWN_2W);
  assert.equal(resolveSerialSlowdown(5), SERIAL_SLOWDOWN_2W);
  assert.equal(resolveSerialSlowdown(8), 1);
});

test("4-shard hosted partitioning splits serial specs across two shards with the hosted calibration", () => {
  const durations = loadShardDurations(durationsManifest);
  const specs = listE2eSpecs();
  const options = { parallelWorkers: EFFECTIVE_PARALLEL_SPEEDUP, serialSlowdown: SERIAL_SLOWDOWN_2W };
  const shards = partitionE2eShards(specs, TARGET_HOSTED_SHARD_COUNT, durations, options);
  assert.equal(shards.length, TARGET_HOSTED_SHARD_COUNT);
  assert.deepEqual([...shards.flatMap((shard) => shard.files)].sort(), [...specs].sort());
  const serialShards = shards.filter((shard) => shard.mode === "serial");
  assert.ok(
    serialShards.length >= 2,
    `hosted runs must not put every serial spec on one shard: ${serialShards.map((s) => s.files.length).join(",")}`,
  );
});

test("the CLI applies the hosted serial calibration by default on a 4-vCPU runner", () => {
  const env = { ...process.env };
  delete env.PAPERCLIP_E2E_PARALLEL_SPEEDUP;
  delete env.PAPERCLIP_E2E_SERIAL_SLOWDOWN;
  const fourCpus = "data:text/javascript,import os from 'node:os'; os.availableParallelism = () => 4;";
  const shards = Array.from({ length: TARGET_HOSTED_SHARD_COUNT }, (_, index) => {
    const result = spawnSync(
      process.execPath,
      ["--import", fourCpus, script, "--shard-index", String(index), "--shard-count", String(TARGET_HOSTED_SHARD_COUNT)],
      { cwd: repoRoot, encoding: "utf8", env },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split(/\s+/).filter(Boolean);
  });
  const serialShards = shards.filter((files) => files.some(isSerialE2eSpec));
  assert.equal(serialShards.length, 2);
  for (const files of serialShards) assert.ok(files.every(isSerialE2eSpec));
});

test("16-shard AWS partitioning stays complete, segregated, and balanced under 85s estimated wall-clock", () => {
  const durations = loadShardDurations(durationsManifest);
  const specs = listE2eSpecs();
  const fallbackWeight = defaultSuiteWeight(durations);
  const shards = partitionE2eShards(specs, TARGET_AWS_SHARD_COUNT, durations, {
    parallelWorkers: EFFECTIVE_PARALLEL_SPEEDUP_4W,
  });
  assert.equal(shards.length, TARGET_AWS_SHARD_COUNT);
  const combined = shards.flatMap((shard) => shard.files);
  assert.deepEqual([...combined].sort(), [...specs].sort());
  for (const shard of shards) {
    assert.ok(shard.files.length > 0, "no 16-shard bucket may be empty");
    const serialCount = shard.files.filter(isSerialE2eSpec).length;
    assert.ok(
      serialCount === 0 || serialCount === shard.files.length,
      `16-shard bucket must not mix serial and parallel specs: ${shard.files.join(", ")}`,
    );
  }
  const wallWeights = shards.map((shard) => {
    const serialSum = shard.files.reduce((sum, file) => sum + (durations[file] ?? fallbackWeight), 0);
    return shard.mode === "parallel" ? serialSum / EFFECTIVE_PARALLEL_SPEEDUP_4W : serialSum;
  });
  const heaviest = Math.max(...wallWeights);
  const totalWall = wallWeights.reduce((sum, weight) => sum + weight, 0);
  const largestSerialSpec = Math.max(
    0,
    ...specs.filter(isSerialE2eSpec).map((file) => durations[file] ?? fallbackWeight),
  );
  const bound = Math.max((totalWall / TARGET_AWS_SHARD_COUNT) * 1.15, largestSerialSpec);
  assert.ok(
    heaviest <= bound,
    `heaviest 16-shard bucket ${Math.round(heaviest)}ms exceeds the balance bound (${Math.round(bound)}ms)`,
  );
  assert.ok(
    heaviest <= 85_000,
    `heaviest 16-shard bucket ${Math.round(heaviest)}ms exceeds 85s Phase 5 ceiling`,
  );
});

test("4-shard hosted partitioning stays complete and segregated on 4-vCPU runners", () => {
  const durations = loadShardDurations(durationsManifest);
  const specs = listE2eSpecs();
  const shards = partitionE2eShards(specs, TARGET_HOSTED_SHARD_COUNT, durations, {
    parallelWorkers: EFFECTIVE_PARALLEL_SPEEDUP,
  });
  assert.equal(shards.length, TARGET_HOSTED_SHARD_COUNT);
  const combined = shards.flatMap((shard) => shard.files);
  assert.deepEqual([...combined].sort(), [...specs].sort());
  for (const shard of shards) {
    assert.ok(shard.files.length > 0, "no 4-shard hosted bucket may be empty");
    const serialCount = shard.files.filter(isSerialE2eSpec).length;
    assert.ok(
      serialCount === 0 || serialCount === shard.files.length,
      `4-shard hosted bucket must not mix serial and parallel specs: ${shard.files.join(", ")}`,
    );
  }
});

test("the duration manifest only names specs that still exist", () => {
  const durations = loadShardDurations(durationsManifest);
  assert.ok(Object.keys(durations).length > 0, "expected a populated duration manifest");
  const specs = new Set(listE2eSpecs());
  for (const file of Object.keys(durations)) {
    assert.ok(specs.has(file), `duration manifest names a spec that no longer runs: ${file}`);
  }
});

test("the weighted partition keeps the shards close to balanced", () => {
  const durations = loadShardDurations(durationsManifest);
  const specs = listE2eSpecs();
  const fallbackWeight = defaultSuiteWeight(durations);
  const shards = partitionE2eShards(specs, SHARD_COUNT, durations, {
    parallelWorkers: EFFECTIVE_PARALLEL_SPEEDUP_4W,
  });
  const wallWeights = shards.map((shard) => {
    const serialSum = shard.files.reduce((sum, file) => sum + (durations[file] ?? fallbackWeight), 0);
    return shard.mode === "parallel" ? serialSum / EFFECTIVE_PARALLEL_SPEEDUP_4W : serialSum;
  });

  const heaviest = Math.max(...wallWeights);
  const totalWall = wallWeights.reduce((sum, weight) => sum + weight, 0);
  const largestSerialSpec = Math.max(
    0,
    ...specs.filter(isSerialE2eSpec).map((file) => durations[file] ?? fallbackWeight),
  );
  const bound = Math.max((totalWall / SHARD_COUNT) * 1.15, largestSerialSpec);
  assert.ok(
    heaviest <= bound,
    `heaviest shard ${Math.round(heaviest)}ms exceeds the balance bound (${Math.round(bound)}ms)`,
  );
});

test("shard arguments are validated", () => {
  for (const args of [
    ["--shard-index", "2", "--shard-count", "2"],
    ["--shard-index", "-1", "--shard-count", "2"],
    ["--shard-index", "0", "--shard-count", "0"],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: repoRoot, encoding: "utf8" });
    assert.notEqual(result.status, 0, `expected failure for ${args.join(" ")}`);
  }
});

test("the stacked PR scope selector runs full CI only where intended", () => {
  assert.equal(runStackScope(null, "master").full_ci, "true");
  assert.equal(
    runStackScope({ position: 11, size: 11, base: { ref: "master" } }, "stack-10").full_ci,
    "true",
  );
  assert.equal(
    runStackScope({ position: 1, size: 11, base: { ref: "master" } }, "master").full_ci,
    "true",
  );
  assert.equal(
    runStackScope({ position: 6, size: 11, base: { ref: "master" } }, "stack-5").full_ci,
    "false",
  );
  assert.equal(
    runStackScope({ position: "invalid", size: 11, base: { ref: "master" } }, "stack-5").full_ci,
    "true",
  );
});
