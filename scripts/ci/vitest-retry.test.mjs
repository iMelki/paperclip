import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  cloudReadinessWorkflowName,
  mergeQueueWorkflowName,
  prWorkflowName,
  stableRunRetryArgs,
  vitestRetryCount,
} from "./vitest-retry.mjs";

test("PR, merge-queue, and Cloud readiness workflows share one default retry while honoring explicit overrides", () => {
  for (const workflow of [prWorkflowName, mergeQueueWorkflowName, cloudReadinessWorkflowName]) {
    assert.equal(vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: workflow }), 1, workflow);
    assert.equal(
      vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "merge_group", GITHUB_WORKFLOW: workflow }),
      1,
      `${workflow} merge_group`,
    );
    assert.equal(
      vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: workflow, PAPERCLIP_VITEST_RETRY: "0" }),
      0,
      `${workflow} explicit zero`,
    );
  }
});

test("tagged release verification and local runs default to zero retries", () => {
  for (const workflow of ["Release Verify", "Release"]) {
    assert.equal(vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: workflow }), 0, workflow);
  }
  assert.equal(vitestRetryCount({}), 0);
  assert.equal(vitestRetryCount({ PAPERCLIP_VITEST_RETRY: "2" }), 2);
  assert.throws(() => vitestRetryCount({ PAPERCLIP_VITEST_RETRY: "invalid" }), /non-negative integer/);
});

test("the stable runner retries once and reports it in the PR workflow, and nowhere locally", () => {
  const pr = { GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "PR" };
  assert.deepEqual(stableRunRetryArgs("/r.mjs", pr), ["--retry=1", "--reporter=/r.mjs"]);
  assert.deepEqual(stableRunRetryArgs("/r.mjs", { ...pr, PAPERCLIP_VITEST_RETRY: "0" }), ["--reporter=/r.mjs"]);
  assert.deepEqual(stableRunRetryArgs("/r.mjs", { GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "Release" }), ["--reporter=/r.mjs"]);
  assert.deepEqual(stableRunRetryArgs("/r.mjs", {}), []);
  assert.match(readFileSync(new URL("../run-vitest-stable.mjs", import.meta.url), "utf8"), /\.\.\.stableRunRetryArgs\(/);
});
