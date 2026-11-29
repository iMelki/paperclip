import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BaselineGateError,
  classifyFailures,
  evaluateFailedRun,
  evaluateReportFile,
  extractFailures,
  hashFailureMessage,
  loadBaseline,
  normalizeFailureMessage,
} from "./vitest-baseline-gate.mjs";
import { createEphemeralDir } from "./lib/ephemeral-scratch.mjs";

const repoRoot = path.resolve("/work/repo");
const options = { repoRoot, tmpDirs: [path.resolve("/work/tmp")] };

function report(assertions, { file = "suite.test.ts", status = "failed" } = {}) {
  const failed = assertions.filter((item) => item.status === "failed").length;
  return {
    numFailedTests: failed,
    testResults: [{ name: path.join(repoRoot, file), status, assertionResults: assertions }],
  };
}

function failing(fullName, message) {
  return { fullName, title: fullName, ancestorTitles: [], status: "failed", failureMessages: [message] };
}

function pinsFor(...entries) {
  const pins = new Map();
  for (const [id, message] of entries) {
    pins.set(id, new Set([hashFailureMessage(message, options)]));
  }
  return pins;
}

test("a new failure in a test that passes at base blocks", () => {
  const pins = pinsFor(["suite.test.ts::known red", "expected 1 to be 2"]);
  const verdict = evaluateFailedRun(
    report([failing("known red", "expected 1 to be 2"), failing("was green", "boom")]),
    pins,
    options,
  );
  assert.equal(verdict.exitCode, 1);
  assert.match(verdict.lines.join("\n"), /BLOCK new failure: suite\.test\.ts::was green/);
});

test("the same known base failure (same id and message hash) does not block", () => {
  const pins = pinsFor(["suite.test.ts::known red", "expected 1 to be 2"]);
  const verdict = evaluateFailedRun(report([failing("known red", "expected 1 to be 2")]), pins, options);
  assert.equal(verdict.exitCode, 0);
  assert.match(verdict.lines.join("\n"), /WARN known base failure/);
});

test("a changed failure message in an already-red test blocks", () => {
  const pins = pinsFor(["suite.test.ts::known red", "expected 1 to be 2"]);
  const verdict = evaluateFailedRun(report([failing("known red", "expected 1 to be 3")]), pins, options);
  assert.equal(verdict.exitCode, 1);
  assert.match(verdict.lines.join("\n"), /BLOCK changed failure: suite\.test\.ts::known red/);
});

test("a failed run with no listed failure, or a count mismatch, blocks", () => {
  assert.equal(evaluateFailedRun(report([]), new Map(), options).exitCode, 1);
  const mismatch = report([failing("known red", "x")]);
  mismatch.numFailedTests = 2;
  assert.equal(evaluateFailedRun(mismatch, pinsFor(["suite.test.ts::known red", "x"]), options).exitCode, 1);
});

test("a file that fails to load is a failure with its own id, pinned by message", () => {
  const loadFailure = {
    numFailedTests: 0,
    testResults: [{ name: path.join(repoRoot, "broken.test.ts"), status: "failed", message: "Cannot find module 'x'", assertionResults: [] }],
  };
  assert.deepEqual(extractFailures(loadFailure, options).map((item) => item.id), [
    "broken.test.ts::<file-level failure>",
  ]);
  assert.equal(evaluateFailedRun(loadFailure, new Map(), options).exitCode, 1);
  const pins = pinsFor(["broken.test.ts::<file-level failure>", "Cannot find module 'x'"]);
  assert.equal(evaluateFailedRun(loadFailure, pins, options).exitCode, 0);
});

test("normalization removes color, stack frames, durations and per-run temp paths only", () => {
  const first = normalizeFailureMessage(
    `\u001b[31mError: EBUSY ${path.resolve("/work/tmp")}${path.sep}run-1a2b${path.sep}x took 12 ms\u001b[39m\n    at foo (${repoRoot}/a.ts:1:1)`,
    options,
  );
  const second = normalizeFailureMessage(
    `Error: EBUSY ${path.resolve("/work/tmp")}${path.sep}run-9z8y${path.sep}x took 40 ms\n    at bar (${repoRoot}/b.ts:9:9)`,
    options,
  );
  assert.equal(first, second);
  assert.notEqual(first, normalizeFailureMessage("Error: ENOENT", options));
});

test("classification is by id first, then hash", () => {
  const pins = pinsFor(["a::x", "m"]);
  const sample = (id, message) => ({ id, messageSha256: hashFailureMessage(message, options) });
  const result = classifyFailures([sample("a::x", "m"), sample("a::x", "n"), sample("b::y", "m")], pins);
  assert.equal(result.known.length, 1);
  assert.equal(result.changed.length, 1);
  assert.equal(result.added.length, 1);
});

test("an unreadable, malformed or missing baseline and a missing report fail closed", () => {
  const scratch = createEphemeralDir({ owner: "claude", purpose: "basegate" });
  const reportPath = path.join(scratch, "report.json");
  writeFileSync(reportPath, JSON.stringify(report([failing("t", "m")])));
  const baselinePath = path.join(scratch, "baseline.json");
  assert.equal(evaluateReportFile(reportPath, baselinePath, options).exitCode, 1);
  writeFileSync(baselinePath, "{not json");
  assert.equal(evaluateReportFile(reportPath, baselinePath, options).exitCode, 1);
  writeFileSync(baselinePath, JSON.stringify({ version: 1, failures: [{ id: "a", messageSha256: "short" }] }));
  assert.throws(() => loadBaseline(baselinePath), BaselineGateError);
  writeFileSync(baselinePath, JSON.stringify({ version: 1, failures: [] }));
  assert.equal(evaluateReportFile(path.join(scratch, "none.json"), baselinePath, options).exitCode, 1);
  writeFileSync(reportPath, "{broken");
  assert.equal(evaluateReportFile(reportPath, baselinePath, options).exitCode, 1);
});

test("the committed baseline file loads", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  assert.ok(loadBaseline(path.join(here, "vitest-known-base-failures.json")) instanceof Map);
});
