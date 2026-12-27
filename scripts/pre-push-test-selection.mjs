#!/usr/bin/env node

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[mc]?[jt]sx?$/i;
const SOURCE_FILE_PATTERN = /\.[mc]?[jt]sx?$/i;
const GENERATED_PATH_PATTERN = /(^|\/)generated(\/|$)|\.generated\.[mc]?[jt]sx?$/i;
const NODE_TEST_PATTERN = /^(?:scripts\/.*\.test\.mjs|\.github\/scripts\/tests\/.*\.test\.mjs)$/i;
const PLAYWRIGHT_TEST_PATTERN = /^tests\/(?:e2e|release-smoke|storybook-visual)\/.*\.spec\.[mc]?[jt]s$/i;

const ROOT_VITEST_PROJECTS = [
  "server",
  "ui",
  "cli",
  "packages/shared",
  "packages/skills-catalog",
  "packages/db",
  "packages/adapter-utils",
  "packages/adapters/claude-local",
  "packages/adapters/codex-local",
  "packages/adapters/cursor-cloud",
  "packages/adapters/cursor-local",
  "packages/adapters/gemini-local",
  "packages/adapters/grok-local",
  "packages/adapters/hermes",
  "packages/adapters/openclaw-gateway",
  "packages/adapters/opencode-local",
  "packages/adapters/pi-local",
  "packages/plugins/sdk",
  "packages/plugins/create-paperclip-plugin",
];

const HOSTED_CI_PATH_PATTERNS = [
  /^\.github\/workflows\//,
  /^\.husky\//,
  /(^|\/)package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /(^|\/)vitest(?:\.workspace|\.config)?\.[mc]?[jt]s$/,
  /(^|\/)playwright\.config\.[mc]?[jt]s$/,
  /^scripts\/pre-push-check\.(?:ps1|sh)$/,
  /^scripts\/(?:run-vitest-stable|run-pre-push-tests|pre-push-test-selection)\.mjs$/,
];

const NON_PRODUCTION_PATH_PATTERNS = [
  /(?:^|\/)(?:README|CHANGELOG|OPEN_TASKS|LICENSE|AUTHORING)(?:\.[^/]*)?$/i,
  /^[^/]+\.md$/i,
  /^(?:doc|docs)\//,
];

// Some suites intentionally exercise production code through a higher-level
// contract test whose name cannot be derived from the source filename. Keep
// those exceptions explicit and exact instead of widening test discovery to
// an unbounded import-graph scan.
const DECLARED_SOURCE_TESTS = new Map([
  // Explicit higher-level contracts for board synchronization, scope and packaging.
  [
    "packages/adapters/hermes/src/server/skills.ts",
    [
      "packages/adapters/hermes/src/index.test.ts",
      "packages/adapters/hermes/src/server/execute.tool-env.test.ts",
      "packages/adapters/hermes/src/server/skills.confinement.test.ts"
    ],
  ],
  [
    "packages/adapters/hermes/src/server/api-url.ts",
    ["packages/adapters/hermes/src/server/execute.launch-binding.test.ts"],
  ],
  [
    "packages/db/src/index.ts",
    [
      "packages/db/src/pipelines-schema.test.ts"
    ],
  ],
  [
    "packages/shared/src/types/plugin.ts",
    [
      "packages/shared/src/validators/plugin.test.ts",
      "server/src/__tests__/plugin-company-job-scope.test.ts"
    ],
  ],
  [
    "scripts/cli-bundled-npm-dependencies.mjs",
    [
      "scripts/acpx-patch-packaging.test.mjs"
    ],
  ],
  [
    "scripts/prepare-bundled-package.mjs",
    [
      "scripts/acpx-patch-packaging.test.mjs"
    ],
  ],
  [
    "server/src/__tests__/helpers/board-import-fixture-db.ts",
    [
      "server/src/__tests__/board-import-fixture-pipes.test.ts",
      "server/src/__tests__/plugin-imported-issues.test.ts"
    ],
  ],
  [
    "server/src/__tests__/github-project-schedule-grant-v1.fixture.ts",
    [
      "server/src/__tests__/github-project-durable-targets.test.ts",
      "server/src/__tests__/plugin-github-project-board.test.ts"
    ],
  ],
  [
    "server/src/__tests__/helpers/github-project-board-job-targets-v1.fixture.ts",
    [
      "server/src/__tests__/github-project-durable-targets.test.ts",
      "server/src/__tests__/plugin-github-project-board.test.ts"
    ],
  ],
  [
    "server/src/__tests__/helpers/plugin-github-project-schedule-grants-v1.fixture.ts",
    ["server/src/__tests__/plugin-github-project-board.test.ts"],
  ],
  [
    "server/src/routes/plugins.ts",
    [
      "server/src/__tests__/plugin-job-status-route.test.ts",
      "server/src/__tests__/plugin-routes-authz.test.ts"
    ],
  ],
  [
    "server/src/services/github-project-board-failure-reason.ts",
    [
      "server/src/__tests__/github-project-consent-digest.test.ts"
    ],
  ],
  [
    "server/src/services/github-project-board-job-targets.ts",
    [
      "server/src/__tests__/plugin-github-project-schedule-grants.test.ts",
      "server/src/__tests__/plugin-github-project-schedule-db.test.ts"
    ],
  ],
  [
    "server/src/services/github-project-existing-reference-contract.ts",
    [
      "server/src/__tests__/github-project-existing-reference-contract.test.ts"
    ],
  ],
  [
    "server/src/services/github-project-existing-reference.ts",
    [
      "server/src/__tests__/plugin-github-project-schedule-db.test.ts"
    ],
  ],
  [
    "server/src/services/github-project-schedule-grant-contract.ts",
    [
      "server/src/__tests__/plugin-github-project-schedule-grants.test.ts",
      "server/src/__tests__/plugin-github-project-schedule-db.test.ts"
    ],
  ],
  [
    "server/src/services/github-project-scheduled-contract.ts",
    [
      "server/src/__tests__/github-project-scheduled-progress.test.ts",
      "server/src/__tests__/plugin-github-project-schedule-db.test.ts"
    ],
  ],
  [
    "server/src/services/plugin-github-project-scheduled.ts",
    [
      "server/src/__tests__/plugin-github-project-schedule-db.test.ts"
    ],
  ],
  [
    "server/src/services/plugin-job-batch.ts",
    [
      "server/src/__tests__/plugin-company-job-batch.test.ts",
      "server/src/__tests__/plugin-job-scheduler-company-scope.test.ts"
    ],
  ],
  [
    "server/src/services/plugin-job-scope.ts",
    [
      "server/src/__tests__/plugin-company-job-scope.test.ts"
    ],
  ],
  [
    "server/src/services/tool-connection-mutation-lock.ts",
    [
      "server/src/__tests__/tool-access-service.test.ts"
    ],
  ],
  [
    "server/src/index.ts",
    ["server/src/__tests__/server-startup-feedback-export.test.ts"],
  ],
  [
    "scripts/lib/ephemeral-scratch.mjs",
    ["packages/db/src/test-discovery.test.ts"],
  ],
  [
    "tests/e2e/onboarding-hire-route.ts",
    ["tests/e2e/onboarding-hire-route.spec.ts"],
  ],
  [
    "scripts/lib/pr45-disposition-policy.mjs",
    ["scripts/generate-pr45-disposition-manifest.test.mjs"],
  ],
  [
    "scripts/lib/unified-zero-patch.mjs",
    ["scripts/generate-pr45-disposition-manifest.test.mjs"],
  ],
  [
    "server/src/middleware/http-logger.ts",
    ["server/src/__tests__/http-log-redaction.test.ts"],
  ],
  [
    "server/src/__tests__/fixtures/plugin-worker-invocation-scope.cjs",
    ["server/src/__tests__/plugin-worker-manager.test.ts"],
  ],
  [
    "packages/db/src/schema/issues.ts",
    ["packages/db/src/coordination-schema.test.ts"],
  ],
  [
    // The job warden's contract is Job Object custody of a test-owned process
    // tree, so it is exercised through the process-tree contract test rather
    // than a sibling of its own: that suite imports acquireWindowsTestJobCustody
    // directly and drives a real warden against a live grandchild.
    "packages/db/src/windows-test-job-warden.ts",
    ["packages/db/src/test-windows-process-tree.test.ts"],
  ],
  [
    "scripts/prepare-package-for-publish.mjs",
    ["scripts/package-lifecycle.test.mjs"],
  ],
  [
    "scripts/restore-package-after-publish.mjs",
    ["scripts/package-lifecycle.test.mjs"],
  ],
  [
    "scripts/lint-changed-workflows.mjs",
    ["scripts/lint-changed-workflows.test.mjs"],
  ],
  // Fork restorations on the upstream sync branch: these modules are exercised
  // through the higher-level suites that import them, not by a sibling test.
  ["server/src/modules/agent-lifecycle/adapters/approvals.ts", ["server/src/__tests__/approvals-service.test.ts"]],
  ["server/src/modules/agent-lifecycle/adapters/postgres.ts", ["server/src/modules/agent-lifecycle/__tests__/lifecycle.test.ts"]],
  ["server/src/modules/agent-lifecycle/adapters/records.ts", ["server/src/__tests__/paused-agent-setup.test.ts"]],
  ["server/src/services/agent-hiring.ts", ["server/src/__tests__/paused-agent-setup.test.ts", "server/src/__tests__/agent-hire-idempotency-routes.test.ts"]],
  ["server/src/services/heartbeat/__tests__/run-control-fixtures.ts", ["server/src/services/heartbeat/run-control.test.ts"]],
  ["server/src/services/issue-assignment-wakeup.ts", ["server/src/__tests__/routines-service.test.ts", "server/src/__tests__/heartbeat-refused-assignment-wake.test.ts"]],
  ["server/src/services/plugin-job-scheduler.ts", ["server/src/__tests__/plugin-job-scheduler-company-scope.test.ts", "server/src/__tests__/plugin-job-scheduler-native-board-scope.test.ts", "server/src/__tests__/plugin-job-resume-arming.test.ts"]],
  ["server/src/services/recovery/service.ts", ["server/src/__tests__/issue-recovery-actions.test.ts"]],
  ["server/src/services/recovery/run-result-read.ts", ["server/src/__tests__/issue-recovery-actions.test.ts"]],
  ["server/src/services/tool-access/catalog/descriptors.ts", ["server/src/__tests__/tool-access-service.test.ts", "server/src/__tests__/github-oauth-connection.test.ts"]],
  ["server/src/services/tool-access/catalog/discovery.ts", ["server/src/__tests__/tool-access-service.test.ts"]],
  ["server/src/services/tool-access/catalog/health.ts", ["server/src/__tests__/tool-access-service.test.ts"]],
  ["server/src/services/tool-access/catalog/publication.ts", ["server/src/__tests__/tool-access-service.test.ts"]],
  ["server/src/services/tool-access/connections/installs.ts", ["server/src/__tests__/tool-access-service.test.ts"]],
  ["server/src/services/tool-access/github-oauth-helpers.ts", ["server/src/__tests__/github-oauth-connection.test.ts"]],
  ["server/src/services/tool-access/oauth/authorization-start.ts", ["server/src/__tests__/github-oauth-connection.test.ts", "server/src/__tests__/tool-access-service.test.ts"]],
  ["server/src/services/tool-access/oauth/client-registration.ts", ["server/src/__tests__/github-oauth-connection.test.ts", "server/src/__tests__/tool-access-service.test.ts"]],
  ["server/src/services/tool-access/oauth/connection-refresh.ts", ["server/src/__tests__/github-oauth-connection.test.ts"]],
  ["server/src/services/tool-access/oauth/metadata.ts", ["server/src/__tests__/tool-oauth-github-compatibility.test.ts"]],
  ["server/src/services/tool-access/oauth/provider-errors.ts", ["server/src/__tests__/github-oauth-connection.test.ts", "server/src/__tests__/tool-oauth-github-compatibility.test.ts"]],
  ["server/src/services/tool-access/remote-http.ts", ["server/src/__tests__/github-oauth-connection.test.ts", "server/src/__tests__/tool-access-service.test.ts"]],
  [
    "packages/shared/src/index.ts",
    [
      "packages/shared/src/validators/tool-access.test.ts"
    ],
  ],
  [
    "packages/shared/src/types/index.ts",
    [
      "packages/shared/src/validators/tool-access.test.ts"
    ],
  ],
  [
    "packages/shared/src/types/tool-access.ts",
    [
      "packages/shared/src/validators/tool-access.test.ts"
    ],
  ],
  [
    "packages/shared/src/validators/index.ts",
    [
      "packages/shared/src/validators/tool-access.test.ts"
    ],
  ],
  [
    "scripts/mcp-fixtures/servers/acp-echo-agent.mjs",
    [
      "packages/adapter-utils/src/acpx-engine/spawn-smoke.test.ts"
    ],
  ],
  [
    "server/src/__tests__/heartbeat-process-recovery.helper.ts",
    [
      "server/src/__tests__/heartbeat-process-recovery-part-1.test.ts",
      "server/src/__tests__/heartbeat-process-recovery-part-2.test.ts",
      "server/src/__tests__/heartbeat-process-recovery-part-3.test.ts",
      "server/src/__tests__/heartbeat-process-recovery-part-4.test.ts"
    ],
  ],
  [
    "server/src/__tests__/helpers/plugin-job-scheduler-fixture.ts",
    [
      "server/src/__tests__/plugin-job-scheduler-company-scope.test.ts",
      "server/src/__tests__/plugin-job-scheduler-native-board-scope.test.ts"
    ],
  ],
  [
    "server/src/adapters/http/remote-fetch.ts",
    [
      "server/src/__tests__/http-adapter-remote-fetch.test.ts",
      "server/src/adapters/http/execute.test.ts"
    ],
  ],
  [
    "server/src/services/managed-project-checkout-name.ts",
    [
      "server/src/__tests__/heartbeat-managed-clone-credentials.test.ts",
      "server/src/services/remote-workspace-migration.test.ts"
    ],
  ],
  [
    "server/src/services/tool-access/credential-access.ts",
    [
      "server/src/__tests__/tool-gateway.test.ts"
    ],
  ],
  [
    "ui/src/pages/ApprovalDetail.tsx",
    [
      "ui/src/pages/ApprovalAndRoutineDetail.cache.test.tsx",
      "ui/src/pages/SearchApprovalsChatResponsibilities.ready.test.tsx"
    ],
  ],
  [
    "ui/src/pages/CrossIssueCollaborationUxLab.tsx",
    [
      "ui/src/pages/lab-pages.fork.test.tsx"
    ],
  ],
  [
    "ui/src/pages/DesignGuide.tsx",
    [
      "ui/src/pages/lab-pages.fork.test.tsx"
    ],
  ],
  [
    "ui/src/pages/ResponsibleUserDenialUxLab.tsx",
    [
      "ui/src/pages/lab-pages.fork.test.tsx"
    ],
  ],
]);

export class TestSelectionIntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = "TestSelectionIntegrityError";
  }
}

export function normalizeRepoPath(file) {
  if (typeof file !== "string" || file.includes("\0")) {
    throw new TestSelectionIntegrityError("changed paths must be non-null strings");
  }
  if (file.trim() !== file) {
    throw new TestSelectionIntegrityError(`changed path contains surrounding whitespace: ${file}`);
  }
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    normalized === "" ||
    path.posix.isAbsolute(normalized) ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split("/").includes("..")
  ) {
    throw new TestSelectionIntegrityError(`changed path escapes the repository: ${file}`);
  }
  return normalized;
}

export function isTestFile(file) {
  return TEST_FILE_PATTERN.test(normalizeRepoPath(file));
}

export function isTestBearingProductionFile(file) {
  const normalized = normalizeRepoPath(file);
  if (!SOURCE_FILE_PATTERN.test(normalized) || isTestFile(normalized) || /\.d\.[mc]?ts$/i.test(normalized)) {
    return false;
  }
  if (GENERATED_PATH_PATTERN.test(normalized)) return false;
  if (DECLARED_SOURCE_TESTS.has(normalized)) return true;
  return (
    /^(?:server|ui|cli)\/src\//.test(normalized) ||
    /^packages\/.+\/src\//.test(normalized) ||
    /^scripts\/.+\.[mc]?[jt]sx?$/i.test(normalized) ||
    /^\.github\/scripts\/.+\.[mc]?[jt]sx?$/i.test(normalized)
  );
}

export function classifyTestRunner(file) {
  const normalized = normalizeRepoPath(file);
  if (NODE_TEST_PATTERN.test(normalized)) return "node-test";
  if (PLAYWRIGHT_TEST_PATTERN.test(normalized)) return "hosted-playwright";
  if (
    ROOT_VITEST_PROJECTS.some(
      (projectRoot) => normalized === projectRoot || normalized.startsWith(`${projectRoot}/`),
    )
  ) {
    return "vitest";
  }
  return "hosted-unregistered";
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertPathInsideRepo(repoRoot, absolutePath) {
  const relative = path.relative(repoRoot, absolutePath);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new TestSelectionIntegrityError(`test discovery escaped the repository: ${absolutePath}`);
  }
}

function normalizeNativePath(file) {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveWithoutSymlink(repoRoot, relativePath, absolutePath) {
  let realPath;
  try {
    realPath = realpathSync(absolutePath);
  } catch (error) {
    throw new TestSelectionIntegrityError(
      `cannot resolve ${relativePath}: ${error?.code ?? error?.message}`,
    );
  }
  assertPathInsideRepo(repoRoot, realPath);
  if (normalizeNativePath(realPath) !== normalizeNativePath(absolutePath)) {
    throw new TestSelectionIntegrityError(
      `symbolic-link traversal is not valid for test selection: ${relativePath}`,
    );
  }
  return realPath;
}

function readPathKind(repoRoot, relativePath) {
  const absolutePath = path.resolve(repoRoot, relativePath);
  assertPathInsideRepo(repoRoot, absolutePath);
  let stats;
  try {
    stats = lstatSync(absolutePath);
  } catch (error) {
    if (error?.code === "ENOENT") return "absent";
    throw new TestSelectionIntegrityError(
      `cannot inspect ${relativePath}: ${error?.code ?? error?.message}`,
    );
  }
  if (stats.isSymbolicLink()) {
    throw new TestSelectionIntegrityError(`symbolic links are not valid test-selection inputs: ${relativePath}`);
  }
  resolveWithoutSymlink(repoRoot, relativePath, absolutePath);
  return stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "unsupported";
}

function discoverSiblingTests(repoRoot, sourceFile) {
  const normalized = normalizeRepoPath(sourceFile);
  const sourceDirectory = path.posix.dirname(normalized);
  const parentDirectory = path.posix.dirname(sourceDirectory);
  const sourceStem = path.posix.basename(normalized).replace(SOURCE_FILE_PATTERN, "");
  const candidateName = new RegExp(
    `^${escapeRegExp(sourceStem)}(?:[.-].*)?\\.(?:test|spec)\\.[mc]?[jt]sx?$`,
    "i",
  );
  const candidateDirectories = new Set([
    sourceDirectory,
    `${sourceDirectory}/__tests__`,
    `${sourceDirectory}/tests`,
    parentDirectory,
    `${parentDirectory}/__tests__`,
    `${parentDirectory}/tests`,
  ]);
  const matches = [];

  for (const relativeDirectory of candidateDirectories) {
    if (relativeDirectory === ".") continue;
    const kind = readPathKind(repoRoot, relativeDirectory);
    if (kind === "absent") continue;
    if (kind !== "directory") {
      throw new TestSelectionIntegrityError(`test candidate path is not a directory: ${relativeDirectory}`);
    }
    const absoluteDirectory = path.resolve(repoRoot, relativeDirectory);
    resolveWithoutSymlink(repoRoot, relativeDirectory, absoluteDirectory);
    let entries;
    try {
      entries = readdirSync(absoluteDirectory, { withFileTypes: true });
    } catch (error) {
      throw new TestSelectionIntegrityError(
        `cannot list test candidate directory ${relativeDirectory}: ${error?.code ?? error?.message}`,
      );
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        throw new TestSelectionIntegrityError(
          `symbolic link in test candidate directory is not allowed: ${relativeDirectory}/${entry.name}`,
        );
      }
      if (!entry.isFile() || !candidateName.test(entry.name)) continue;
      matches.push(normalizeRepoPath(path.posix.join(relativeDirectory, entry.name)));
    }
  }

  return matches.sort();
}

function discoverDeclaredTests(repoRoot, sourceFile) {
  const declaredTests = DECLARED_SOURCE_TESTS.get(normalizeRepoPath(sourceFile)) ?? [];
  const matches = [];
  const errors = [];

  for (const declaredTest of declaredTests) {
    const normalizedTest = normalizeRepoPath(declaredTest);
    const kind = readPathKind(repoRoot, normalizedTest);
    if (kind !== "file") {
      errors.push(
        `declared deterministic test is not a regular file: ${sourceFile} -> ${normalizedTest}`,
      );
      continue;
    }
    matches.push(normalizedTest);
  }

  return { tests: matches.sort(), errors };
}

function isHostedCiPath(file) {
  if (NON_PRODUCTION_PATH_PATTERNS.some((pattern) => pattern.test(file))) return false;
  if (HOSTED_CI_PATH_PATTERNS.some((pattern) => pattern.test(file))) return true;
  return !isTestFile(file) && !isTestBearingProductionFile(file);
}

export function selectPrePushTests({ repoRoot, changedFiles, trackedFiles }) {
  if (!Array.isArray(changedFiles)) {
    throw new TestSelectionIntegrityError("changed files must be supplied as an array");
  }
  if (!(trackedFiles instanceof Set)) {
    throw new TestSelectionIntegrityError(
      "tracked files from the pushed HEAD are required for deterministic test selection",
    );
  }
  const normalizedChanges = [...new Set(changedFiles.map(normalizeRepoPath))].sort();
  if (normalizedChanges.length === 0) {
    throw new TestSelectionIntegrityError("the push contains no resolvable changed paths");
  }

  const changedTestFiles = [];
  const removedTestFiles = [];
  for (const file of normalizedChanges.filter(isTestFile)) {
    const kind = readPathKind(repoRoot, file);
    if (kind === "absent") removedTestFiles.push(file);
    else if (kind === "file") changedTestFiles.push(file);
    else throw new TestSelectionIntegrityError(`changed test is not a regular file: ${file}`);
  }

  const productionFiles = normalizedChanges.filter(isTestBearingProductionFile);
  const selected = new Set(changedTestFiles);
  const coverage = [];
  const uncoveredProductionFiles = [];
  const removedProductionFiles = [];
  const declaredCoverageErrors = [];
  for (const sourceFile of productionFiles) {
    const sourceKind = readPathKind(repoRoot, sourceFile);
    if (sourceKind !== "absent" && sourceKind !== "file") {
      throw new TestSelectionIntegrityError(`changed production path is not a regular file: ${sourceFile}`);
    }
    const siblingTests = discoverSiblingTests(repoRoot, sourceFile);
    const declared = discoverDeclaredTests(repoRoot, sourceFile);
    const deterministicTests = [...new Set([...siblingTests, ...declared.tests])].sort();
    coverage.push({
      sourceFile,
      sourceRemoved: sourceKind === "absent",
      siblingTests,
      declaredTests: declared.tests,
    });
    declaredCoverageErrors.push(...declared.errors);
    if (sourceKind === "absent") removedProductionFiles.push(sourceFile);
    else if (deterministicTests.length === 0) uncoveredProductionFiles.push(sourceFile);
    deterministicTests.forEach((file) => selected.add(file));
  }

  const vitestFiles = [];
  const nodeTestFiles = [];
  const hostedTestFiles = [];
  for (const file of [...selected].sort()) {
    const runner = classifyTestRunner(file);
    if (runner === "vitest") vitestFiles.push(file);
    else if (runner === "node-test") nodeTestFiles.push(file);
    else hostedTestFiles.push(file);
  }

  const hostedCiFiles = [...new Set([
    ...normalizedChanges.filter(isHostedCiPath),
    ...hostedTestFiles,
    ...removedTestFiles,
    ...removedProductionFiles.filter(
      (file) => !coverage.some(
        (item) => item.sourceFile === file
          && (item.siblingTests.length > 0 || item.declaredTests.length > 0),
      ),
    ),
  ])].sort();
  const nonProductionFiles = normalizedChanges.filter(
    (file) => NON_PRODUCTION_PATH_PATTERNS.some((pattern) => pattern.test(file)),
  );
  const selectionErrors = [
    ...uncoveredProductionFiles.map(
      (file) => `test-bearing production file lacks a deterministic sibling or declared test: ${file}`,
    ),
    ...declaredCoverageErrors,
    ...[...selected]
      .filter((file) => !trackedFiles.has(file))
      .map((file) => `selected test is not tracked in the pushed HEAD: ${file}`),
  ];

  return {
    mode: "exact-runner-aware-tests",
    changedFiles: normalizedChanges,
    changedTestFiles,
    removedTestFiles,
    productionFiles,
    removedProductionFiles,
    coverage,
    selectedTests: [...selected].sort(),
    vitestFiles,
    nodeTestFiles,
    hostedTestFiles,
    hostedCiFiles,
    nonProductionFiles,
    uncoveredProductionFiles,
    selectionErrors,
  };
}
