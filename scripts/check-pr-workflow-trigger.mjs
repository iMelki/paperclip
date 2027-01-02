#!/usr/bin/env node

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { isMainModule } from "./is-main-module.mjs";

const REQUIRED_POLICY_VALIDATION_COMMANDS = [
  "node ./scripts/check-no-git-push.mjs",
  "node ./scripts/check-pr-workflow-trigger.mjs",
];

const REQUIRED_JOB_KEYS = {
  "secret-scan": new Set(["name", "runs-on", "timeout-minutes", "permissions", "steps"]),
  policy: new Set(["name", "needs", "runs-on", "timeout-minutes", "outputs", "permissions", "steps"]),
};

const REQUIRED_POLICY_TEST_PATHS = [
  "./scripts/check-no-git-push-source.test.mjs",
  "./scripts/git-push-scan-integrity.test.mjs",
  "./scripts/check-no-git-push.test.mjs",
  "./scripts/check-pr-workflow-trigger.test.mjs",
  "./scripts/is-main-module.test.mjs",
  "./scripts/pre-push-callers.test.mjs",
  "./scripts/pre-push-test-selection.test.mjs",
  "./scripts/run-vitest-direct.test.mjs",
  "./scripts/__tests__/run-vitest-stable-shard.test.mjs",
  "./scripts/scan-pre-push-secrets.test.mjs",
  "./scripts/run-pre-push-tests.test.mjs",
  "./scripts/verify-gitleaks.test.mjs",
];

function extractTopLevelBlock(workflow, key) {
  const lines = workflow.replaceAll("\r\n", "\n").split("\n");
  const keyPattern = new RegExp(`^(?:${key}|"${key}"|'${key}')\\s*:\\s*$`);
  const start = lines.findIndex((line) => keyPattern.test(line));
  if (start < 0) return null;
  const block = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    // YAML comments do not close a mapping, even at column zero. Keep them in
    // the block so later indented entries are still validated; readers skip comments.
    if (line !== "" && !/^\s/.test(line) && !/^\s*#/.test(line)) break;
    block.push(line);
  }
  return block.join("\n");
}

function extractEventBlock(onBlock, eventName) {
  const lines = onBlock.split("\n");
  const eventPattern = new RegExp(
    `^  (?:${eventName}|"${eventName}"|'${eventName}')\\s*:\\s*$`,
  );
  const start = lines.findIndex((line) => eventPattern.test(line));
  if (start < 0) return null;
  const block = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^  (?:[A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*:\s*/.test(line)) break;
    block.push(line);
  }
  return block.join("\n");
}

function extractEventList(eventBlock, key) {
  const lines = eventBlock.split("\n");
  const keyPattern = new RegExp(`^    (?:${key}|"${key}"|'${key}')\\s*:\\s*$`);
  const start = lines.findIndex((line) => keyPattern.test(line));
  if (start < 0) return [];
  const values = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^    (?:[A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*:\s*/.test(line)) break;
    const match = line.match(/^\s{6}-\s+([^#\s]+)\s*$/);
    if (match) values.push(match[1]);
  }
  return values;
}

function validatePlainMappingKeys(
  block,
  indent,
  allowedKeys,
  label,
  { allowInlineValues = false } = {},
) {
  const prefix = " ".repeat(indent);
  const childPrefix = `${prefix} `;
  const keys = [];
  const failures = [];
  for (const line of block.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (!line.startsWith(prefix) || line.startsWith(childPrefix)) continue;
    const suffix = allowInlineValues ? ".*$" : "(?:#.*)?$";
    const match = line.match(new RegExp(`^${prefix}([A-Za-z0-9_-]+)\\s*:\\s*${suffix}`));
    if (!match) {
      failures.push(`${label} contains an unsupported, encoded, or inline mapping key: ${line.trim()}`);
      continue;
    }
    keys.push(match[1]);
    if (allowedKeys && !allowedKeys.has(match[1])) {
      failures.push(`${label} contains unsupported key ${match[1]}`);
    }
  }
  return { keys, failures };
}

function readRunScalar(stepLines, runIndex) {
  const declaration = stepLines[runIndex].match(/^        run:\s*(.*?)\s*$/);
  if (!declaration) return null;
  const value = declaration[1];
  if (!/^[>|][+-]?$/.test(value)) return value;
  const commandLines = [];
  for (let index = runIndex + 1; index < stepLines.length; index += 1) {
    const line = stepLines[index];
    if (line.trim() !== "" && !/^\s{10}/.test(line)) break;
    const content = line.replace(/^\s{10}/, "").trim();
    if (content !== "" && !content.startsWith("#")) commandLines.push(content);
  }
  return commandLines.join(" ");
}

function extractStepRuns(jobBlock) {
  const lines = jobBlock.split("\n");
  const starts = lines
    .map((line, index) => (/^      -\s+/.test(line) ? index : -1))
    .filter((index) => index >= 0);
  const steps = [];
  for (let position = 0; position < starts.length; position += 1) {
    const start = starts[position];
    let end = starts[position + 1] ?? lines.length;
    for (let index = start + 1; index < end; index += 1) {
      if (lines[index].trim() !== "" && /^ {0,4}\S/.test(lines[index])) {
        end = index;
        break;
      }
    }
    const stepLines = lines.slice(start, end);
    const stepKeys = [];
    let ambiguousMapping = false;
    const openerKey = stepLines[0].match(/^      -\s+([A-Za-z0-9_-]+)\s*:/)?.[1];
    if (!openerKey) ambiguousMapping = true;
    else stepKeys.push(openerKey);
    for (const line of stepLines.slice(1)) {
      if (line.trim() === "" || line.trimStart().startsWith("#") || !/^ {8}\S/.test(line)) continue;
      const key = line.match(/^        ([A-Za-z0-9_-]+)\s*:/)?.[1];
      if (!key) ambiguousMapping = true;
      else stepKeys.push(key);
    }
    if (new Set(stepKeys).size !== stepKeys.length) ambiguousMapping = true;
    const runIndexes = stepLines
      .map((line, index) => (/^        run\s*:/.test(line) ? index : -1))
      .filter((index) => index >= 0);
    if (runIndexes.length !== 1) continue;
    steps.push({
      command: readRunScalar(stepLines, runIndexes[0]),
      masksFailure:
        ambiguousMapping ||
        stepKeys.some((key) => !["name", "run"].includes(key)),
    });
  }
  return steps;
}

function containsShellControl(command) {
  return /&&|\|\||[;&|]/.test(command ?? "");
}

function hasExactUnmaskedStep(steps, command) {
  return steps.some(
    (step) => step.command === command && !step.masksFailure && !containsShellControl(step.command),
  );
}

function collectActiveNodeTestPaths(steps) {
  const testPaths = new Set();
  for (const step of steps) {
    if (step.masksFailure || containsShellControl(step.command)) continue;
    const tokens = step.command?.trim().split(/\s+/) ?? [];
    const paths = tokens.slice(2);
    if (
      tokens[0] !== "node" ||
      tokens[1] !== "--test" ||
      paths.length === 0 ||
      paths.some((testPath) => !/^\.\/scripts\/\S+\.test\.mjs$/.test(testPath))
    ) {
      continue;
    }
    paths.forEach((testPath) => testPaths.add(testPath));
  }
  return testPaths;
}

function validateTopLevelMapping(workflow) {
  const keys = [];
  const failures = [];
  for (const line of workflow.replaceAll("\r\n", "\n").split("\n")) {
    if (line.trim() === "" || line.startsWith("#") || /^---\s*$/.test(line)) continue;
    if (/^\s/.test(line)) continue;
    const match = line.match(/^([A-Za-z0-9_-]+)\s*:/);
    if (!match) {
      if (line.includes(":")) {
        failures.push(`workflow contains an unsupported or encoded top-level mapping key: ${line.trim()}`);
      }
      continue;
    }
    keys.push(match[1]);
  }
  for (const key of new Set(keys)) {
    if (keys.filter((candidate) => candidate === key).length > 1) {
      failures.push(`workflow must not define duplicate top-level ${key} keys`);
    }
  }
  if (keys.filter((key) => key === "on").length !== 1) {
    failures.push("workflow must define exactly one plain top-level on block");
  }
  for (const forbidden of ["env", "defaults"]) {
    if (keys.includes(forbidden)) {
      failures.push(`workflow must not define top-level ${forbidden} execution context`);
    }
  }
  return failures;
}

export function validatePrWorkflowTrigger(workflow) {
  const failures = [...validateTopLevelMapping(workflow), ...validateLayout(workflow)];
  validateTrigger(workflow, failures);
  validateJobs(workflow, failures);
  validateGrants(workflow, failures);
  return [...new Set(failures)];
}

function validateTrigger(workflow, failures) {
  const onBlock = extractTopLevelBlock(workflow, "on");
  if (onBlock === null) {
    failures.push("workflow is missing a top-level on block");
    return;
  }
  if (/^  (?:push|"push"|'push')\s*:/m.test(onBlock)) {
    failures.push("workflow must not define a push event; dev validation uses the admitted local lane");
  }
  const eventKeys = validatePlainMappingKeys(
    onBlock,
    2,
    new Set(["pull_request"]),
    "workflow on block",
  );
  failures.push(...eventKeys.failures);
  if (eventKeys.keys.filter((key) => key === "pull_request").length !== 1) {
    failures.push("workflow must define exactly one plain pull_request event");
  }
  const pullRequestBlock = extractEventBlock(onBlock, "pull_request");
  if (pullRequestBlock === null) {
    failures.push("workflow must define the pull_request event");
    return;
  }
  const pullRequestKeys = validatePlainMappingKeys(
    pullRequestBlock,
    4,
    new Set(["branches"]),
    "pull_request block",
  );
  failures.push(...pullRequestKeys.failures);
  if (pullRequestKeys.keys.filter((key) => key === "branches").length !== 1) {
    failures.push("pull_request must define exactly one plain branches list");
  }
  const branches = new Set(extractEventList(pullRequestBlock, "branches"));
  const allowedTargets = new Set(["master", "dev", "agent/codex/129-upstream-host-integration"]);
  for (const required of allowedTargets) {
    if (!branches.has(required)) failures.push(`pull_request.branches is missing ${required}`);
  }
  for (const target of branches) {
    if (!allowedTargets.has(target)) {
      failures.push(`pull_request.branches has unsupported target ${target}; dev uses admitted local validation`);
    }
  }
}

function validateJobs(workflow, failures) {
  const jobsBlock = extractTopLevelBlock(workflow, "jobs");
  if (jobsBlock === null) {
    failures.push("workflow is missing a top-level jobs block");
    return;
  }
  const jobKeys = validatePlainMappingKeys(jobsBlock, 2, null, "workflow jobs block");
  failures.push(...jobKeys.failures);
  for (const requiredJob of ["secret-scan", "policy"]) {
    if (jobKeys.keys.filter((key) => key === requiredJob).length !== 1) {
      failures.push(`workflow must define exactly one plain ${requiredJob} job`);
    }
  }
  validateSecretJob(jobsBlock, failures);
  validatePolicyJob(jobsBlock, failures);
  validateJobGuards(jobsBlock, jobKeys.keys, failures);
}

// Same-repo guard: the job runs unless the event is a pull request from a fork.
const SAME_REPO_GUARD =
  `"((github.event_name != 'pull_request' && github.event_name != 'pull_request_target') || github.event.pull_request.head.repo.full_name == github.repository)"`;

// The repository is public and the machine is the fork's own. Every job must carry
// one of these exact guards. Outside pr.yml it may also join the guard to further
// conditions by "and". This is one layer; the repository's approval setting
// for outside contributors is another and has to stay on.
const ACCEPTED_GUARD_LINES = new Set([
  `    if: ${SAME_REPO_GUARD}`,
  `    if: ${SAME_REPO_GUARD.slice(0, -1)} && (always())"`,
]);
const OWN_RUNNER_LINE = "    runs-on: [self-hosted, rf-paperclip]";

const UPSTREAM_ONLY_CONDITION = "github.repository == 'paperclipai/paperclip'";

// The sync brings upstream's own workflows along. Their jobs need a condition that is only
// true in upstream's repository, so they never run here, whatever event starts them.
function runsOnlyUpstream(jobsBlock, jobName) {
  return jobRequires(jobsBlock, jobName, UPSTREAM_ONLY_CONDITION);
}

// True only when the job cannot run unless `required` holds: its condition joins `required`
// to everything else by "and". Anything that this cannot read with certainty counts as no.
function jobRequires(jobsBlock, jobName, required) {
  const lines = (extractEventBlock(jobsBlock, jobName) ?? "").split("\n");
  const ifIndexes = lines.flatMap((line, index) => (/^    (?:if|"if"|'if')\s*:/.test(line) ? [index] : []));
  if (ifIndexes.length !== 1) return false;
  const first = /^    if: (.+)$/.exec(lines[ifIndexes[0]])?.[1].trim();
  if (!first) return false;
  const rest = [];
  for (const line of lines.slice(ifIndexes[0] + 1)) {
    if (line.trim() !== "" && !/^ {5}/.test(line)) break;
    rest.push(line.trim());
  }
  const isBlock = first === ">-";
  let condition = (isBlock ? rest : [first, ...rest]).join(" ").trim();
  if (!isBlock) {
    if (/^".*"$/.test(condition)) condition = condition.slice(1, -1).trim();
    // A comment, an escape, or a second pair of quotes can read differently here than on GitHub.
    if (/["#\\]/.test(condition)) return false;
  }
  const wrapped = /^\$\{\{(.*)\}\}$/.exec(condition);
  if (wrapped) condition = wrapped[1].trim();
  if (/\$\{\{|\}\}/.test(condition)) return false;
  return conditionRequires(condition, required);
}

function conditionRequires(condition, required) {
  return (splitTopLevelAnd(condition) ?? []).some((part) =>
    part === required || (/^\(.*\)$/.test(part) && conditionRequires(part.slice(1, -1), required)));
}

// Gives the parts of "a && b && c", or null when a top-level "or" or an open bracket makes it unclear.
function splitTopLevelAnd(condition) {
  const parts = [""];
  let depth = 0;
  for (const token of condition.match(/'[^']*'|&&|\|\||[\s\S]/g) ?? []) {
    if (token === "'") return null;
    if (token === "(") depth += 1;
    if (token === ")") depth -= 1;
    if (depth < 0 || (depth === 0 && token === "||")) return null;
    if (depth === 0 && token === "&&") parts.push("");
    else parts[parts.length - 1] += token;
  }
  return depth === 0 ? parts.map((part) => part.trim().replace(/\s+/g, " ")) : null;
}

function validateJobGuards(jobsBlock, jobNames, failures, { allowFurtherConditions = false } = {}) {
  for (const jobName of jobNames) {
    const lines = (extractEventBlock(jobsBlock, jobName) ?? "").split("\n");
    const ifIndexes = lines.flatMap((line, index) => (/^    (?:if|"if"|'if')\s*:/.test(line) ? [index] : []));
    const nextLine = lines.slice(ifIndexes[0] + 1).find((line) => line.trim() !== "") ?? "";
    // The guard is complete on its own line; an indented next line would belong to the condition.
    const exactGuard = ACCEPTED_GUARD_LINES.has(lines[ifIndexes[0]]) && !/^ {5}/.test(nextLine);
    if (ifIndexes.length !== 1 || !(exactGuard ||
      (allowFurtherConditions && jobRequires(jobsBlock, jobName, SAME_REPO_GUARD.slice(1, -1))))) {
      failures.push(`${jobName} job must carry the same-repo guard`);
    }
    const runnerLines = lines.filter((line) => /^    (?:runs-on|"runs-on"|'runs-on')\s*:/.test(line));
    if (runnerLines.length !== 1 || runnerLines[0] !== OWN_RUNNER_LINE) {
      failures.push(`${jobName} job must run exactly once on [self-hosted, rf-paperclip]`);
    }
  }
}

function validateGrants(workflow, failures) {
  for (const line of workflow.replaceAll("\r\n", "\n").split("\n")) {
    if (/\bpermissions["']?\s*:\s*["']?write-all\b/.test(line)) failures.push("workflow must not grant write-all permissions");
    if (/\bsecrets["']?\s*:\s*["']?inherit\b/.test(line)) failures.push("workflow must not pass on all secrets");
  }
}

// This check reads lines, not parsed YAML. Refuse layouts that the two could read differently.
function validateLayout(source) {
  const workflow = source.replaceAll("\r\n", "\n");
  const jobsBlock = extractTopLevelBlock(workflow, "jobs") ?? "";
  const failures = [];
  if (/[^\P{Cc}\n]|[\u2028\u2029]/u.test(workflow)) failures.push("workflow must not contain control characters");
  if (/^(?:---|\.\.\.)/m.test(workflow)) failures.push("workflow must be a single document without markers");
  if (/^(?: | {3})[^\s#]/m.test(jobsBlock)) failures.push("jobs must not use lines indented by 1 or 3 spaces");
  if (/^ {4}[^\sA-Za-z#-]/m.test(jobsBlock)) failures.push("job keys must be plain, without quotes or other marks");
  return failures;
}

// These start only on a push to this repository, on a schedule, or by hand, never for a pull request.
const WORKFLOWS_WITHOUT_PULL_REQUESTS = new Set(["docker.yml", "release.yml", "sync-upstream.yml"]);
const EVENTS_WITHOUT_PULL_REQUESTS = ["push", "schedule", "workflow_dispatch"];

// A job counts as hosted only if its runner is one of the GitHub machines in use. Anything
// else, also a runner that cannot be read, is treated as the fork's own machine.
function usesOwnMachine(jobsBlock, jobNames) {
  return jobNames.length === 0 || jobNames.some((jobName) => {
    const places = (extractEventBlock(jobsBlock, jobName) ?? "").match(/^    (?:runs-on|uses)\s*:.*$/gm) ?? [];
    // A job may also call a workflow of this repository, which is checked as its own file.
    return places.length !== 1 ||
      !/^    (?:runs-on: ubuntu-(?:latest|22\.04)|uses: \.\/\.github\/workflows\/[\w.-]+)$/.test(places[0]);
  });
}

// The called file carries the guard, so the caller only has to start on a known event.
function callsLocalWorkflow(jobsBlock, jobNames) {
  return jobNames.some((jobName) => /^    uses: \.\//m.test(extractEventBlock(jobsBlock, jobName) ?? ""));
}

export function validateOtherWorkflow(fileName, source) {
  const workflow = source.replaceAll("\r\n", "\n");
  const jobsBlock = extractTopLevelBlock(workflow, "jobs");
  const jobKeys = validatePlainMappingKeys(jobsBlock ?? "", 2, null, "jobs block");
  const jobNames = jobKeys.keys;
  const failures = [...jobKeys.failures, ...validateLayout(workflow)];
  const localJobs = jobNames.filter((jobName) => !runsOnlyUpstream(jobsBlock, jobName));
  if (failures.length === 0 && jobNames.length > 0 && localJobs.length === 0) return [];
  const ownMachine = usesOwnMachine(jobsBlock, localJobs);
  if (failures.length === 0 && !ownMachine && !callsLocalWorkflow(jobsBlock, localJobs)) return [];
  const exempt = WORKFLOWS_WITHOUT_PULL_REQUESTS.has(fileName);
  const events = validatePlainMappingKeys(
    extractTopLevelBlock(workflow, "on") ?? "",
    2,
    // A called workflow sees its caller's event, so the guard in its jobs still holds.
    new Set(exempt ? EVENTS_WITHOUT_PULL_REQUESTS : [...EVENTS_WITHOUT_PULL_REQUESTS, "pull_request", "workflow_call"]),
    "on block",
  );
  failures.push(...events.failures);
  if (events.keys.length === 0) failures.push("on block must name its events one per line");
  if (!exempt) {
    if (jobNames.length === 0) failures.push("workflow must define readable jobs");
    if (ownMachine) validateJobGuards(jobsBlock ?? "", localJobs, failures, { allowFurtherConditions: true });
    validateGrants(workflow, failures);
  }
  return failures.map((failure) => `${fileName}: ${failure}`);
}

export function validateOtherWorkflows(directory) {
  return readdirSync(directory)
    .filter((fileName) => /\.ya?ml$/.test(fileName) && fileName !== "pr.yml")
    .flatMap((fileName) => validateOtherWorkflow(fileName, readFileSync(path.join(directory, fileName), "utf8")));
}

function readRequiredJob(jobsBlock, jobName, failures) {
  const job = extractEventBlock(jobsBlock, jobName) ?? "";
  const jobKeys = validatePlainMappingKeys(
    job,
    4,
    null,
    `${jobName} job`,
    { allowInlineValues: true },
  );
  failures.push(...jobKeys.failures);
  const duplicateKeys = [...new Set(
    jobKeys.keys.filter((key, index) => jobKeys.keys.indexOf(key) !== index),
  )];
  if (duplicateKeys.length > 0) {
    failures.push(`${jobName} job must not define duplicate keys: ${duplicateKeys.join(", ")}`);
  }
  if (jobKeys.keys.filter((key) => key === "steps").length !== 1) {
    failures.push(`${jobName} job must define exactly one plain steps block`);
  }
  if (jobKeys.keys.some((key) => ["continue-on-error", "defaults"].includes(key))) {
    failures.push(`${jobName} job must run unconditionally without custom defaults`);
  }
  // The only job-level `if` allowed is the exact same-repo guard, which skips the
  // job solely for pull requests whose head lives in another repository.
  const ifLines = job.match(/^    (?:if|"if"|'if')\s*:.*$/gm) ?? [];
  if (ifLines.some((line) => line !== `    if: ${SAME_REPO_GUARD}`)) {
    failures.push(`${jobName} job if condition must be exactly the same-repo guard`);
  }
  const unsupportedKeys = jobKeys.keys.filter(
    (key) => !REQUIRED_JOB_KEYS[jobName].has(key) && key !== "if",
  );
  if (unsupportedKeys.length > 0) {
    failures.push(`${jobName} job contains unsupported execution keys: ${unsupportedKeys.join(", ")}`);
  }
  if ((job.match(/^    runs-on: \[self-hosted, rf-paperclip\]$/gm) ?? []).length !== 1) {
    failures.push(`${jobName} job must run exactly once on [self-hosted, rf-paperclip]`);
  }
  return { job, steps: extractStepRuns(job) };
}

function validateSecretJob(jobsBlock, failures) {
  const expectedSecretRange =
    'node scripts/verify-gitleaks.mjs --range "${{ github.event.pull_request.base.sha }}..${{ github.event.pull_request.head.sha }}"';
  const { steps } = readRequiredJob(jobsBlock, "secret-scan", failures);
  if (!hasExactUnmaskedStep(steps, expectedSecretRange)) {
    failures.push("workflow must scan the exact pull-request base.sha..head.sha range");
  }
  if (steps.some((step) => {
    const tokens = step.command?.split(/\s+/) ?? [];
    return tokens.includes("scripts/verify-gitleaks.mjs") && tokens.includes("--history");
  })) {
    failures.push("workflow must not use the known-red complete-history secret scan");
  }
}

function validatePolicyJob(jobsBlock, failures) {
  const { job, steps } = readRequiredJob(jobsBlock, "policy", failures);
  if ((job.match(/^    needs: \[secret-scan\]$/gm) ?? []).length !== 1) {
    failures.push("policy job must depend exactly on secret-scan");
  }
  for (const command of REQUIRED_POLICY_VALIDATION_COMMANDS) {
    if (!hasExactUnmaskedStep(steps, command)) {
      failures.push(`workflow policy validation is missing active command: ${command}`);
    }
  }
  const activeTestPaths = collectActiveNodeTestPaths(steps);
  for (const testPath of REQUIRED_POLICY_TEST_PATHS) {
    if (!activeTestPaths.has(testPath)) {
      failures.push(`workflow policy tests are missing ${testPath}`);
    }
  }
}

if (isMainModule(import.meta.url)) {
  const workflowPath = path.resolve(process.cwd(), ".github/workflows/pr.yml");
  try {
    const failures = [
      ...validatePrWorkflowTrigger(readFileSync(workflowPath, "utf8")),
      ...validateOtherWorkflows(path.dirname(workflowPath)),
    ];
    if (failures.length > 0) {
      process.stderr.write(`ERROR: PR workflow trigger policy failed:\n${failures.map((item) => `  ${item}`).join("\n")}\n`);
      process.exit(1);
    }
    process.stdout.write("PR workflow trigger policy passed: preserved master, dev, and upstream integration targets; no push event.\n");
  } catch (error) {
    process.stderr.write(`ERROR: PR workflow trigger policy could not inspect the workflows: ${error.message}\n`);
    process.exit(2);
  }
}
