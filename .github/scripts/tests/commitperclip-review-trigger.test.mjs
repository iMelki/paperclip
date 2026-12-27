import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const workflowPath = fileURLToPath(
  new URL('../../workflows/commitperclip-review.yml', import.meta.url),
);
const workflow = readFileSync(workflowPath, 'utf8');
const lines = workflow.split('\n').filter((line) => !line.trim().startsWith('#'));

test('commitperclip-review.yml never triggers on pull_request_target', () => {
  assert.ok(
    // The trigger itself, not the event name that the same-repository guard compares.
    !lines.some((line) => /^\s*pull_request_target\s*:|^on:.*pull_request_target/.test(line)),
    'commitperclip-review.yml must not use pull_request_target; use pull_request',
  );
});

test('commitperclip-review.yml triggers on pull_request', () => {
  assert.ok(
    lines.some((line) => /^\s{2}pull_request:\s*$/.test(line)),
    'commitperclip-review.yml must trigger on pull_request',
  );
});

test('commitperclip-review.yml only checks out the base sha', () => {
  assert.match(workflow, /^\s+ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/m);
  assert.ok(!/^\s+ref: \$\{\{ github\.event\.pull_request\.head\./m.test(workflow));
});

test('commitperclip-review.yml skips the secret token step for fork-head PRs', () => {
  const sameRepo = "github.event.pull_request.head.repo.full_name == github.repository";
  const tokenStep = workflow.split('- name: ').find((step) => step.startsWith('Generate commitperclip token'));
  assert.ok(tokenStep, 'token step present');
  assert.ok(tokenStep.includes(sameRepo), 'token step must be gated to same-repo PRs');
});

test('every uses: line in commitperclip-review.yml is pinned to a full sha', () => {
  for (const line of workflow.split('\n').filter((l) => /^\s*-?\s*uses:/.test(l))) {
    assert.match(line, /@[0-9a-f]{40}(\s|$)/, line);
  }
});

test('commitperclip-review.yml skips every bot-token step for Dependabot PRs', () => {
  const steps = workflow.split('- name: ');
  for (const name of ['Generate commitperclip token', 'Run quality gates', 'Run security gates']) {
    const step = steps.find((s) => s.startsWith(name));
    assert.ok(step, `${name} step present`);
    assert.ok(
      step.includes("github.event.pull_request.user.login != 'dependabot[bot]'"),
      `${name} must skip Dependabot PRs, which get no Actions secrets on pull_request`,
    );
  }
});

test('commitperclip-review.yml excludes only dev while preserving other PR targets and activity types', () => {
  const onBlock = workflow.slice(workflow.indexOf("on:"), workflow.indexOf("\npermissions:"));
  assert.match(onBlock, /^  pull_request:\n    branches-ignore:\n      - dev\n    types: \[opened, synchronize, reopened\]$/m);
  assert.equal((onBlock.match(/^      - /gm) ?? []).length, 1);
  assert.ok(!/^    branches:/m.test(onBlock));
});
