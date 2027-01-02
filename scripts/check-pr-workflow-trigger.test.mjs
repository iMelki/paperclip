import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { validateOtherWorkflow, validateOtherWorkflows, validatePrWorkflowTrigger } from "./check-pr-workflow-trigger.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowDirectory = path.join(repoRoot, ".github/workflows");
const realWorkflow = readFileSync(path.join(workflowDirectory, "pr.yml"), "utf8").replaceAll("\r\n", "\n");
const readWorkflow = (name) => readFileSync(path.join(workflowDirectory, name), "utf8").replaceAll("\r\n", "\n");

test("the real PR workflow preserves master, dev, and the upstream integration target without a push event", () => {
  assert.deepEqual(validatePrWorkflowTrigger(realWorkflow), []);
});

test("the policy job must run the stable Vitest runner regression suite", () => {
  const broken = realWorkflow.replace(
    "./scripts/__tests__/run-vitest-stable-shard.test.mjs",
    "./scripts/__tests__/removed-stable-shard.test.mjs",
  );
  assert.notEqual(broken, realWorkflow, "negative fixture must remove the shard regression suite");
  assert.ok(
    validatePrWorkflowTrigger(broken).includes(
      "workflow policy tests are missing ./scripts/__tests__/run-vitest-stable-shard.test.mjs",
    ),
  );
});

test("removing master fails for the exact missing-branch reason", () => {
  const broken = realWorkflow.replace(/^\s{6}- master\s*$/m, "");
  assert.notEqual(broken, realWorkflow, "negative fixture must remove master");
  assert.deepEqual(validatePrWorkflowTrigger(broken), ["pull_request.branches is missing master"]);
});

test("removing dev fails for the exact missing-branch reason", () => {
  const broken = realWorkflow.replace(/^\s{6}- dev\s*$/m, "");
  assert.notEqual(broken, realWorkflow, "negative fixture must remove dev");
  assert.deepEqual(validatePrWorkflowTrigger(broken), ["pull_request.branches is missing dev"]);
});

test("wildcard branch targets fail closed instead of launching hosted jobs", () => {
  for (const target of ["*", "**"]) {
    const broken = realWorkflow.replace(/^    branches:\s*$/m, `    branches:\n      - ${target}`);
    assert.notEqual(broken, realWorkflow, "negative fixture must add a forbidden target");
    assert.ok(validatePrWorkflowTrigger(broken).includes(
      `pull_request.branches has unsupported target ${target}; dev uses admitted local validation`,
    ));
  }
});

test("removing the preserved upstream integration target fails closed", () => {
  const broken = realWorkflow.replace(/^\s{6}- agent\/codex\/129-upstream-host-integration\s*$/m, "");
  assert.notEqual(broken, realWorkflow, "negative fixture must remove the preserved integration target");
  assert.deepEqual(validatePrWorkflowTrigger(broken), [
    "pull_request.branches is missing agent/codex/129-upstream-host-integration",
  ]);
});

test("adding a push event fails even when pull-request coverage remains", () => {
  const broken = realWorkflow.replace(/^on:\s*$/m, "on:\n  push:\n    branches:\n      - dev");
  assert.notEqual(broken, realWorkflow, "negative fixture must add push:dev");
  assert.ok(
    validatePrWorkflowTrigger(broken).includes(
      "workflow must not define a push event; dev validation uses the admitted local lane",
    ),
  );
});

test("a column-zero comment cannot hide a later event in the on block", () => {
  const broken = realWorkflow.replace(
    /^concurrency:\s*$/m,
    "# This comment does not close the on mapping.\n  push:\n    branches:\n      - dev\nconcurrency:",
  );
  assert.notEqual(broken, realWorkflow, "negative fixture must add a push after a comment");
  assert.ok(
    validatePrWorkflowTrigger(broken).includes(
      "workflow must not define a push event; dev validation uses the admitted local lane",
    ),
  );
});

test("quoted or whitespace-padded push keys cannot bypass the no-push policy", () => {
  for (const pushKey of ['"push":', "'push':", "push :"]) {
    const broken = realWorkflow.replace(/^on:\s*$/m, `on:\n  ${pushKey}\n    branches:\n      - dev`);
    assert.notEqual(broken, realWorkflow, `negative fixture must add ${pushKey}`);
    assert.ok(
      validatePrWorkflowTrigger(broken).includes(
        "workflow must not define a push event; dev validation uses the admitted local lane",
      ),
    );
  }
});

test("escaped and duplicate YAML keys fail closed instead of overriding the checked mapping", () => {
  const escapedPush = realWorkflow.replace(
    /^on:\s*$/m,
    'on:\n  "pu\\u0073h":\n    branches:\n      - dev',
  );
  const escapedFailures = validatePrWorkflowTrigger(escapedPush);
  assert.ok(
    escapedFailures.some((failure) => failure.includes("unsupported, encoded, or inline mapping key")),
    escapedFailures.join("\n"),
  );

  const duplicateEvent = realWorkflow.replace(
    /^  pull_request:\s*$/m,
    "  pull_request:\n    branches:\n      - master\n      - dev\n  pull_request:",
  );
  assert.ok(
    validatePrWorkflowTrigger(duplicateEvent).includes(
      "workflow must define exactly one plain pull_request event",
    ),
  );

  const duplicateBranches = realWorkflow.replace(
    /^    branches:\s*$/m,
    "    branches:\n      - master\n      - dev\n    branches:",
  );
  assert.ok(
    validatePrWorkflowTrigger(duplicateBranches).includes(
      "pull_request must define exactly one plain branches list",
    ),
  );

  const duplicateOn = `${realWorkflow}\non:\n  pull_request:\n    branches:\n      - master\n      - dev\n`;
  assert.ok(
    validatePrWorkflowTrigger(duplicateOn).includes(
      "workflow must define exactly one plain top-level on block",
    ),
  );

  const escapedOn = realWorkflow.replace(/^on:\s*$/m, '"o\\u006e":');
  const escapedOnFailures = validatePrWorkflowTrigger(escapedOn);
  assert.ok(
    escapedOnFailures.some((failure) => failure.includes("encoded top-level mapping key")),
    escapedOnFailures.join("\n"),
  );
});

test("the exact secret range and gate regression list cannot be removed", () => {
  const noRange = realWorkflow.replace(
    '"${{ github.event.pull_request.base.sha }}..${{ github.event.pull_request.head.sha }}"',
    "--history",
  );
  assert.notEqual(noRange, realWorkflow, "negative fixture must replace the exact range");
  const rangeFailures = validatePrWorkflowTrigger(noRange);
  assert.ok(rangeFailures.includes("workflow must scan the exact pull-request base.sha..head.sha range"));
  assert.ok(rangeFailures.includes("workflow must not use the known-red complete-history secret scan"));

  const missingTest = realWorkflow.replace("./scripts/run-pre-push-tests.test.mjs", "");
  assert.notEqual(missingTest, realWorkflow, "negative fixture must remove a gate regression");
  assert.ok(
    validatePrWorkflowTrigger(missingTest).includes(
      "workflow policy tests are missing ./scripts/run-pre-push-tests.test.mjs",
    ),
  );
});

test("required policy tests may be reordered and split across unmasked node steps", () => {
  const reordered = realWorkflow
    .replace("./scripts/check-no-git-push-source.test.mjs", "__SOURCE_TEST__")
    .replace("./scripts/check-no-git-push.test.mjs", "./scripts/check-no-git-push-source.test.mjs")
    .replace("__SOURCE_TEST__", "./scripts/check-no-git-push.test.mjs");
  const regrouped = reordered
    .replace(/^\s{10}\.\/scripts\/git-push-scan-integrity\.test\.mjs\r?$/m, "")
    .replace(
      /^      - name: Validate PR workflow trigger policy\r?$/m,
      "      - name: Test scan integrity independently\n" +
        "        run: node --test ./scripts/git-push-scan-integrity.test.mjs\n\n" +
        "      - name: Validate PR workflow trigger policy",
    );
  assert.notEqual(regrouped, realWorkflow, "fixture must reorder and regroup policy tests");
  assert.deepEqual(validatePrWorkflowTrigger(regrouped), []);
});

test("comments, conditional steps, and masked test commands cannot impersonate active gates", () => {
  const commentedRange = realWorkflow.replace(
    /^\s{10}node scripts\/verify-gitleaks\.mjs --range$/m,
    "          # node scripts/verify-gitleaks.mjs --range",
  );
  assert.ok(
    validatePrWorkflowTrigger(commentedRange).includes(
      "workflow must scan the exact pull-request base.sha..head.sha range",
    ),
  );

  const conditionalRange = realWorkflow.replace(
    /^        run: >-\s*$/m,
    "        if: false\n        run: >-",
  );
  assert.ok(
    validatePrWorkflowTrigger(conditionalRange).includes(
      "workflow must scan the exact pull-request base.sha..head.sha range",
    ),
  );

  const commentedTest = realWorkflow.replace(
    "          ./scripts/run-pre-push-tests.test.mjs",
    "          # ./scripts/run-pre-push-tests.test.mjs",
  );
  assert.ok(
    validatePrWorkflowTrigger(commentedTest).includes(
      "workflow policy tests are missing ./scripts/run-pre-push-tests.test.mjs",
    ),
  );

  const maskedTest = realWorkflow.replace(
    "          ./scripts/run-pre-push-tests.test.mjs",
    "          ./scripts/run-pre-push-tests.test.mjs||true",
  );
  const maskedFailures = validatePrWorkflowTrigger(maskedTest);
  assert.ok(
    maskedFailures.includes(
      "workflow policy tests are missing ./scripts/run-pre-push-tests.test.mjs",
    ),
    maskedFailures.join("\n"),
  );

  const duplicateRun = realWorkflow.replace(
    /^        run: >-\s*$/m,
    '        run: >-\n          node scripts/verify-gitleaks.mjs --range\n          "${{ github.event.pull_request.base.sha }}..${{ github.event.pull_request.head.sha }}"\n        "run": echo skipped',
  );
  assert.ok(
    validatePrWorkflowTrigger(duplicateRun).includes(
      "workflow must scan the exact pull-request base.sha..head.sha range",
    ),
  );
});

test("job defaults, continue-on-error, custom shells, and missing validations fail closed", () => {
  for (const maskingConfig of [
    "    continue-on-error: true",
    "    defaults:\n      run:\n        shell: bash {0} || true",
  ]) {
    const broken = realWorkflow.replace(/^  policy:\s*$/m, `  policy:\n${maskingConfig}`);
    assert.ok(
      validatePrWorkflowTrigger(broken).includes(
        "policy job must run unconditionally without custom defaults",
      ),
    );
  }

  const hostileSecretShell = realWorkflow.replace(
    /^        run: >-\s*$/m,
    "        shell: bash {0} || true\n        run: >-",
  );
  assert.ok(
    validatePrWorkflowTrigger(hostileSecretShell).includes(
      "workflow must scan the exact pull-request base.sha..head.sha range",
    ),
  );

  const hostileTestShell = realWorkflow.replace(
    "        run: node --test ./scripts/check-pr-workflow-trigger.test.mjs",
    "        shell: bash {0} || true\n        run: node --test ./scripts/check-pr-workflow-trigger.test.mjs",
  );
  assert.ok(
    validatePrWorkflowTrigger(hostileTestShell).includes(
      "workflow policy tests are missing ./scripts/check-pr-workflow-trigger.test.mjs",
    ),
  );

  for (const hostileStepConfig of [
    "        working-directory: ./shadow-policy",
    "        env:\n          NODE_OPTIONS: --require=./shadow-policy.cjs",
  ]) {
    const broken = realWorkflow.replace(
      "        run: node ./scripts/check-no-git-push.mjs",
      `${hostileStepConfig}\n        run: node ./scripts/check-no-git-push.mjs`,
    );
    assert.notEqual(broken, realWorkflow, "negative fixture must add hostile step execution context");
    assert.ok(
      validatePrWorkflowTrigger(broken).includes(
        "workflow policy validation is missing active command: node ./scripts/check-no-git-push.mjs",
      ),
      hostileStepConfig,
    );
  }

  for (const opener of ["if: false", "continue-on-error: true", "shell: bash"]) {
    const broken = realWorkflow.replace(
      "      - name: Validate PR workflow trigger policy",
      `      - ${opener}`,
    );
    assert.notEqual(broken, realWorkflow, `negative fixture must put ${opener} on the step opener`);
    assert.ok(
      validatePrWorkflowTrigger(broken).includes(
        "workflow policy validation is missing active command: node ./scripts/check-pr-workflow-trigger.mjs",
      ),
      `expected opener ${opener} to mask the required command`,
    );
  }

  const missingValidation = realWorkflow.replace(
    "        run: node ./scripts/check-no-git-push.mjs",
    "        run: echo skipped",
  );
  assert.ok(
    validatePrWorkflowTrigger(missingValidation).includes(
      "workflow policy validation is missing active command: node ./scripts/check-no-git-push.mjs",
    ),
  );
});

test("global and required-job execution context cannot replace the validated tools", () => {
  for (const topLevelConfig of [
    "env:\n  NODE_OPTIONS: --require=./shadow-policy.cjs\n",
    "defaults:\n  run:\n    working-directory: ./shadow-policy\n",
  ]) {
    const broken = realWorkflow.replace(/^jobs:\s*$/m, `${topLevelConfig}\njobs:`);
    assert.notEqual(broken, realWorkflow, "negative fixture must inject top-level execution context");
    assert.ok(
      validatePrWorkflowTrigger(broken).some((failure) =>
        failure.startsWith("workflow must not define top-level")),
      topLevelConfig,
    );
  }

  for (const { job, hostileConfig } of [
    { job: "secret-scan", hostileConfig: "    env:\n      NODE_OPTIONS: --require=./shadow-secret.cjs" },
    { job: "policy", hostileConfig: "    container: attacker.invalid/policy:latest" },
    { job: "policy", hostileConfig: "    services:\n      node:\n        image: attacker.invalid/node:latest" },
  ]) {
    const broken = realWorkflow.replace(new RegExp(`^  ${job}:\\s*$`, "m"), `  ${job}:\n${hostileConfig}`);
    assert.notEqual(broken, realWorkflow, `negative fixture must inject ${job} execution context`);
    assert.ok(
      validatePrWorkflowTrigger(broken).some((failure) =>
        failure.startsWith(`${job} job contains unsupported execution keys:`)),
      hostileConfig,
    );
  }

  const hostedRunner = realWorkflow.replace(
    /^(  secret-scan:[\s\S]*?)^    runs-on: \[self-hosted, rf-paperclip\]$/m,
    "$1    runs-on: ubuntu-latest",
  );
  assert.notEqual(hostedRunner, realWorkflow, "negative fixture must replace the secret-scan runner");
  assert.ok(
    validatePrWorkflowTrigger(hostedRunner).includes(
      "secret-scan job must run exactly once on [self-hosted, rf-paperclip]",
    ),
  );

  const duplicateRunner = realWorkflow.replace(
    /^(  secret-scan:[\s\S]*?^    runs-on: \[self-hosted, rf-paperclip\])$/m,
    "$1\n    runs-on: self-hosted",
  );
  assert.notEqual(duplicateRunner, realWorkflow, "negative fixture must duplicate a job key");
  assert.ok(
    validatePrWorkflowTrigger(duplicateRunner).includes(
      "secret-scan job must not define duplicate keys: runs-on",
    ),
  );

  const missingSecretDependency = realWorkflow.replace(
    "    needs: [secret-scan]",
    "    needs: [build]",
  );
  assert.notEqual(
    missingSecretDependency,
    realWorkflow,
    "negative fixture must replace the policy dependency",
  );
  assert.ok(
    validatePrWorkflowTrigger(missingSecretDependency).includes(
      "policy job must depend exactly on secret-scan",
    ),
  );
});

const SAME_REPO_GUARD_LINE =
  `    if: "((github.event_name != 'pull_request' && github.event_name != 'pull_request_target') || github.event.pull_request.head.repo.full_name == github.repository)"`;

function replaceJobGuard(workflow, job, replacement) {
  const anchor = `  ${job}:\n${SAME_REPO_GUARD_LINE}\n`;
  if (!workflow.includes(anchor)) return workflow;
  return workflow.replace(anchor, `  ${job}:\n${replacement === null ? "" : `${replacement}\n`}`);
}

test("self-hosted rf-paperclip runners with the exact same-repo guard pass", () => {
  for (const job of ["secret-scan", "policy"]) {
    assert.ok(realWorkflow.includes(`  ${job}:\n${SAME_REPO_GUARD_LINE}\n`), `${job} carries the same-repo guard`);
  }
  assert.deepEqual(validatePrWorkflowTrigger(realWorkflow), []);
});

test("every pull request job must carry the same-repo guard", () => {
  const jobsText = realWorkflow.slice(realWorkflow.indexOf("\njobs:\n"));
  const jobs = [...jobsText.matchAll(/^  ([a-z0-9_-]+):$/gm)].map((match) => match[1]);
  assert.ok(jobs.length >= 11, `found only ${jobs.length} jobs`);
  for (const job of jobs) {
    const guard = new RegExp(`^(  ${job}:\\n(?:    .*\\n)*?)    if: .*\\n`, "m");
    for (const [name, line] of [
      ["removed", ""],
      ["weakened", "    if: ${{ always() }}\n"],
      ["head repository ignored", "    if: github.event_name == 'pull_request'\n"],
      ["unquoted form", "    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository\n"],
      ["continued on the next line", `${SAME_REPO_GUARD_LINE}\n      || true\n`],
      ["continued after a blank line", `${SAME_REPO_GUARD_LINE}\n\n      || true\n`],
    ]) {
      const broken = realWorkflow.replace(guard, (_, before) => `${before}${line}`);
      assert.notEqual(broken, realWorkflow, `negative fixture must change the ${job} guard: ${name}`);
      assert.ok(
        validatePrWorkflowTrigger(broken).includes(`${job} job must carry the same-repo guard`),
        `${job}: ${name}`,
      );
    }
  }
  const added = `${realWorkflow.trimEnd()}\n\n  extra_job:\n    runs-on: [self-hosted, rf-paperclip]\n    steps:\n      - run: "true"\n`;
  assert.ok(validatePrWorkflowTrigger(added).includes("extra_job job must carry the same-repo guard"));
});

test("every pull request job runs on the fork's own machine and nowhere else", () => {
  const jobsText = realWorkflow.slice(realWorkflow.indexOf("\njobs:\n"));
  const jobs = [...jobsText.matchAll(/^  ([a-z0-9_-]+):$/gm)].map((match) => match[1]);
  assert.ok(jobs.length >= 11, `found only ${jobs.length} jobs`);
  for (const job of jobs) {
    for (const runner of ["ubuntu-latest", "ubuntu-24.04", "${{ matrix.os }}", "[self-hosted]"]) {
      const broken = realWorkflow.replace(
        new RegExp(`^(  ${job}:[\\s\\S]*?)^    runs-on: \\[self-hosted, rf-paperclip\\]$`, "m"),
        `$1    runs-on: ${runner}`,
      );
      assert.notEqual(broken, realWorkflow, `negative fixture must move ${job} to ${runner}`);
      assert.ok(
        validatePrWorkflowTrigger(broken).includes(
          `${job} job must run exactly once on [self-hosted, rf-paperclip]`,
        ),
        `${job} on ${runner}`,
      );
    }
  }
});

test("unsafe or broadened job-level if guards are rejected", () => {
  for (const job of ["secret-scan", "policy"]) {
    for (const guard of [
      "    if: false",
      "    if: github.event_name != 'pull_request'",
      `    if: "((github.event_name != 'pull_request' && github.event_name != 'pull_request_target') || github.event.pull_request.head.repo.full_name == github.repository || true)"`,
      `${SAME_REPO_GUARD_LINE} && false`,
    ]) {
      const broken = replaceJobGuard(realWorkflow, job, guard);
      assert.notEqual(broken, realWorkflow, `negative fixture must change the ${job} guard`);
      assert.ok(
        validatePrWorkflowTrigger(broken).includes(
          `${job} job if condition must be exactly the same-repo guard`,
        ),
        `${job}: ${guard}`,
      );
    }
  }
});

test("wide grants are rejected", () => {
  for (const [line, expected] of [
    ["    permissions: write-all", "workflow must not grant write-all permissions"],
    ["    secrets: inherit", "workflow must not pass on all secrets"],
  ]) {
    const broken = realWorkflow.replace(/^  build:\n/m, `  build:\n${line}\n`);
    assert.notEqual(broken, realWorkflow, `negative fixture must add ${line.trim()}`);
    assert.deepEqual(validatePrWorkflowTrigger(broken), [expected]);
  }
});

test("every other real workflow passes", () => {
  assert.deepEqual(validateOtherWorkflows(workflowDirectory), []);
});

test("the retarget workflow keeps its guard, runner, and event", () => {
  const name = "pr-retarget-secret-scan.yml";
  const real = readWorkflow(name);
  for (const [label, from, to, expected] of [
    ["guard removed", `${SAME_REPO_GUARD_LINE}\n`, "", "secret-scan-retarget job must carry the same-repo guard"],
    ["guard continued", SAME_REPO_GUARD_LINE, `${SAME_REPO_GUARD_LINE}\n      || true`, "secret-scan-retarget job must carry the same-repo guard"],
    ["other event", "  pull_request:\n", "  pull_request_target:\n", "on block contains unsupported key pull_request_target"],
    ["other runner", "runs-on: [self-hosted, rf-paperclip]", "runs-on: [rf-paperclip]", "secret-scan-retarget job must run exactly once on [self-hosted, rf-paperclip]"],
    ["wide grant", "    permissions:\n      contents: read\n", "    permissions: write-all\n", "workflow must not grant write-all permissions"],
  ]) {
    const broken = real.replace(from, () => to);
    assert.notEqual(broken, real, `negative fixture must change the file: ${label}`);
    assert.deepEqual(validateOtherWorkflow(name, broken), [`${name}: ${expected}`], label);
  }
});

test("a new workflow on the fork's own machine needs the guard", () => {
  const file = (runner, guard = "") =>
    `name: New\non:\n  pull_request:\njobs:\n  extra:\n${guard}    runs-on: ${runner}\n    steps:\n      - run: "true"\n`;
  const missing = "new.yml: extra job must carry the same-repo guard";
  for (const runner of ["[self-hosted, rf-paperclip]", "self-hosted", "RF-Paperclip", "${{ vars.RUNNER }}", "${{ matrix.os }}"]) {
    assert.ok(validateOtherWorkflow("new.yml", file(runner)).includes(missing), runner);
  }
  const list = file("X").replace("runs-on: X", "runs-on:\n      - box");
  assert.ok(validateOtherWorkflow("new.yml", list).includes(missing), "runner list");
  assert.deepEqual(validateOtherWorkflow("new.yml", file("[self-hosted, rf-paperclip]", `${SAME_REPO_GUARD_LINE}\n`)), []);
  assert.deepEqual(validateOtherWorkflow("new.yml", file("ubuntu-latest")), []);
  const quoted = file("box").replace("    runs-on:", '    "runs-on":');
  assert.ok(validateOtherWorkflow("new.yml", quoted).includes(missing), "quoted runner key");
  const directory = mkdtempSync(path.join(tmpdir(), "paperclip-workflows-"));
  writeFileSync(path.join(directory, "new.yml"), file("self-hosted"));
  writeFileSync(path.join(directory, "other.yaml"), file("self-hosted"));
  const found = validateOtherWorkflows(directory);
  assert.ok(found.includes(missing) && found.includes(missing.replace("new.yml", "other.yaml")), found.join("\n"));
  const called = (target) => file("X").replace(/    runs-on: X\n    steps:\n.*\n/, `    uses: ${target}\n`);
  assert.deepEqual(validateOtherWorkflow("new.yml", called("./.github/workflows/release-smoke.yml")), []);
  const calledByComment = called("./.github/workflows/release-smoke.yml").replace("  pull_request:", "  issue_comment:");
  assert.deepEqual(validateOtherWorkflow("new.yml", calledByComment), ["new.yml: on block contains unsupported key issue_comment"]);
  assert.ok(validateOtherWorkflow("new.yml", called("someone/else/.github/workflows/x.yml@v1")).includes(missing));
  for (const unreadable of [
    "name: New\non: pull_request\njobs: { extra: { runs-on: self-hosted } }\n",
    file("self-hosted").replace("  extra:", '  "extra":'),
  ]) {
    assert.notDeepEqual(validateOtherWorkflow("new.yml", unreadable), [], unreadable);
  }
});

test("a job that only runs in upstream's repository needs no guard, and nothing weaker passes", () => {
  const upstream = "github.repository == 'paperclipai/paperclip'";
  const guard = SAME_REPO_GUARD_LINE.replace(/^ {4}if: "|"$/g, "");
  const file = (condition, event = "workflow_run") =>
    `name: New\non:\n  ${event}:\njobs:\n  extra:\n    if: ${condition}\n    runs-on: [self-hosted, rf-paperclip]\n    steps:\n      - run: "true"\n`;
  for (const condition of [
    upstream,
    `"${upstream}"`,
    `\${{ ${upstream} }}`,
    `"${upstream} && (github.event_name == 'push' || always())"`,
    `"always() && (${upstream} && github.ref == 'refs/heads/master')"`,
    `>-\n      ${upstream} &&\n      (startsWith(github.ref, 'CI · #') || contains(fromJSON('["a"]'), 'a'))`,
  ]) {
    assert.deepEqual(validateOtherWorkflow("new.yml", file(condition)), [], condition);
  }
  for (const condition of [
    "github.repository != 'paperclipai/paperclip'",
    "github.repository == 'paperclipai/paperclip-fork'",
    `"!(${upstream})"`,
    `"${upstream} || always()"`,
    `"always() || ${upstream} && always()"`,
    `"(${upstream} || always())"`,
    `"(${upstream}) == false"`,
    `"false == (${upstream})"`,
    `"always() && 'a && ${upstream.replaceAll("'", "''")} && b'"`,
    `true # && ${upstream}`,
    `"true" # "x && ${upstream}"`,
    `${upstream} && \${{ always() }}`,
    `\${{ always() }} || \${{ ${upstream} }}`,
    `"${upstream}\\x20"`,
    `${upstream}\n      || always()`,
    `>-\n      ${upstream}\n      || always()`,
    `|\n      ${upstream}`,
    `${upstream}\n    if: always()`,
  ]) {
    assert.ok(
      validateOtherWorkflow("new.yml", file(condition)).includes("new.yml: extra job must carry the same-repo guard"),
      condition,
    );
  }
  const mixed = `${file(upstream)}  second:\n    runs-on: [self-hosted, rf-paperclip]\n    steps:\n      - run: "true"\n`;
  assert.deepEqual(validateOtherWorkflow("new.yml", mixed), [
    "new.yml: on block contains unsupported key workflow_run",
    "new.yml: second job must carry the same-repo guard",
  ]);
  const further = `"${guard} && (github.event_name == 'push' || always())"`;
  assert.deepEqual(validateOtherWorkflow("new.yml", file(further, "pull_request")), []);
  assert.notDeepEqual(validateOtherWorkflow("new.yml", file(further.replace(" && (git", " || (git"), "pull_request")), []);
});

test("only the GitHub machines in use count as hosted", () => {
  const file = (runner) => `name: New\non:\n  pull_request:\njobs:\n  extra:\n    runs-on: ${runner}\n    steps:\n      - run: "true"\n`;
  for (const runner of ["ubuntu-latest", "ubuntu-22.04"]) assert.deepEqual(validateOtherWorkflow("new.yml", file(runner)), []);
  for (const runner of ["ubuntu-rfbox", "ubuntu-22.04-box", "ubuntu-22x04", "windows-box", "macos-latest"]) {
    assert.ok(validateOtherWorkflow("new.yml", file(runner)).includes("new.yml: extra job must carry the same-repo guard"), runner);
  }
});

test("layouts that this check could misread are refused", () => {
  const hosted = "name: New\non:\n  pull_request:\njobs:\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: \"true\"\n";
  assert.deepEqual(validateOtherWorkflow("new.yml", hosted), []);
  assert.deepEqual(validateOtherWorkflow("new.yml", hosted.replaceAll("\n", "\r\n")), []);
  const edits = [
    [(text) => text.replace(/^name: .*/m, "$& # a\rb"), "workflow must not contain control characters"],
    [(text) => text.replace(/^name: .*/m, "$& # a\u0085b"), "workflow must not contain control characters"],
    [(text) => text.replace(/^name: .*/m, "$& # a\u2028b"), "workflow must not contain control characters"],
    [(text) => `${text}---\non: push\n`, "workflow must be a single document without markers"],
    [(text) => `${text}...\n`, "workflow must be a single document without markers"],
    [(text) => text.replace(/^    steps:$/m, "   env:\n$&"), "jobs must not use lines indented by 1 or 3 spaces"],
    [(text) => text.replace(/^    steps:$/m, " env:\n$&"), "jobs must not use lines indented by 1 or 3 spaces"],
    [(text) => text.replace(/^    steps:$/m, '    "env": {}\n$&'), "job keys must be plain, without quotes or other marks"],
    [(text) => text.replace(/^    steps:$/m, "    ? env\n$&"), "job keys must be plain, without quotes or other marks"],
  ];
  for (const [edit, expected] of edits) {
    assert.notEqual(edit(hosted), hosted);
    assert.ok(validateOtherWorkflow("new.yml", edit(hosted)).includes(`new.yml: ${expected}`), `other file: ${expected}`);
    assert.ok(validatePrWorkflowTrigger(edit(realWorkflow)).includes(expected), `pr.yml: ${expected}`);
  }
});

test("the workflows without pull requests cannot start taking them", () => {
  for (const name of ["docker.yml", "release.yml", "sync-upstream.yml"]) {
    const real = readWorkflow(name);
    for (const event of ["pull_request", "pull_request_target", "issue_comment", "workflow_run"]) {
      const broken = real.replace(/^on:\n/m, `on:\n  ${event}:\n`);
      assert.notEqual(broken, real);
      assert.deepEqual(validateOtherWorkflow(name, broken), [`${name}: on block contains unsupported key ${event}`]);
    }
  }
});

test("browser test shards use their own ports and write nothing into the runner's home", () => {
  const shards = realWorkflow.slice(realWorkflow.indexOf("\n  e2e_shards:\n"), realWorkflow.indexOf("\n  e2e:\n"));
  const ports = [...shards.matchAll(/^            e2e_port: (\d+)$/gm)].map((match) => match[1]);
  assert.equal(ports.length, 3);
  assert.equal(new Set(ports).size, 3, `ports repeat: ${ports}`);
  assert.match(shards, /^          PAPERCLIP_E2E_PORT: \$\{\{ matrix\.e2e_port \}\}$/m);
  assert.doesNotMatch(realWorkflow, /~\/\.paperclip|\$HOME\/\.paperclip/);
});
