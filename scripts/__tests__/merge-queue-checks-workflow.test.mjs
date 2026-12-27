import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { workflowJobBlocks } from "../application-node-policy.mjs";

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const load = name => readFileSync(path.join(directory, name), "utf8");

test("pr-trusted isolates parallel speculative merge groups and guards PR/queue diff steps by event", () => {
  const trusted = load("pr-trusted.yml");
  const concurrencyExpr = trusted.match(/^concurrency:\n  group: \$\{\{ (.+) \}\}$/m)?.[1];
  assert.ok(concurrencyExpr, "pr-trusted concurrency expression must be defined");
  const evalGroup = (github) => vm.runInNewContext(concurrencyExpr, {
    github,
    format: (template, ...args) => template.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])),
  });
  const refA = "refs/heads/gh-readonly-queue/master/pr-101-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const refB = "refs/heads/gh-readonly-queue/master/pr-102-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  assert.notEqual(
    evalGroup({ event_name: "merge_group", ref: refA, event: {} }),
    evalGroup({ event_name: "merge_group", ref: refB, event: {} }),
    "speculative merge groups must not share a cancel-in-progress concurrency group",
  );
  assert.equal(
    evalGroup({ event_name: "pull_request", ref: "refs/pull/42/merge", event: { pull_request: { number: 42 } } }),
    "pr-42",
  );

  const trustedJobs = Object.fromEntries(workflowJobBlocks(trusted));
  assert.match(trustedJobs.policy, /name: Block untrusted lockfile edits\n        id: lockfile_writer\n        if: github\.event_name == 'pull_request'/);
  assert.match(trustedJobs.policy, /if: github\.event_name == 'merge_group'[\s\S]*git archive origin\/master scripts \.github\/scripts[\s\S]*merge-queue-health\.mjs" --verify-master-anchor/);
  assert.match(trustedJobs.policy, /name: Validate migration ordering against target branch\n        if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/);
  assert.match(trustedJobs.policy, /name: Verify release package bootstrap for changed manifests\n        if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/);
  assert.match(trustedJobs.typecheck_release_registry, /typecheck-incremental-v1-.*github\.event\.merge_group\.base_sha/);
  assert.ok(trustedJobs.verify.includes("    name: verify\n"));
  assert.ok(trustedJobs.e2e.includes("    name: e2e\n"));
});

test("queue maintenance executes only protected master code with separate status-write permission", () => {
  const maintenance = load("merge-queue-maintenance.yml");
  assert.match(maintenance, /actions: write/);
  assert.match(maintenance, /checks: write/);
  assert.match(maintenance, /types: \[requested, completed\]/);
  assert.match(maintenance, /delete: null/);
  assert.doesNotMatch(maintenance, /pull_request_target|workflow_run.head_sha|secrets:|id-token:|environment:/);
  for (const job of workflowJobBlocks(maintenance).map(([, body]) => body)) {
    assert.match(job, /github.repository_id == '1170821064'/);
    assert.match(job, /ref: refs\/heads\/master\n          persist-credentials: false/);
    assert.match(job, /node-version-file: .nvmrc/);
  }
});
