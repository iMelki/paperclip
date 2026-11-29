import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BaselineGateError,
  EMPTY_MESSAGE_SHA256,
  classifyFailures,
  evaluateFailedRun,
  evaluateReportFile,
  extractFailures,
  failureId,
  hashFailureMessage,
  loadBaseline,
  normalizeFailureMessage,
} from "./vitest-baseline-gate.mjs";
import { createEphemeralDir } from "./lib/ephemeral-scratch.mjs";
import BaselineSidecarReporter from "./vitest-baseline-reporter.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve("/repo");
const options = { repoRoot, tmpDirs: [path.resolve("/work/tmp")] };
const PROBE = "packages/shared/src/probe-";

function cleanSidecar(overrides = {}) {
  return { version: 1, reason: "failed", unhandledErrorCount: 0, suiteErrors: [], ...overrides };
}

function report(assertions, { file = "suite.test.ts", status = "failed" } = {}) {
  const failed = assertions.filter((item) => item.status === "failed").length;
  return {
    numFailedTests: failed,
    testResults: [{ name: path.join(repoRoot, file), status, assertionResults: assertions }],
  };
}

function failing(title, message, ancestorTitles = []) {
  return { fullName: [...ancestorTitles, title].join(" "), title, ancestorTitles, status: "failed", failureMessages: [message] };
}

function pinsFor(...entries) {
  const pins = new Map();
  for (const [id, message] of entries) {
    const hashes = pins.get(id) ?? new Set();
    hashes.add(hashFailureMessage(message, options));
    pins.set(id, hashes);
  }
  return pins;
}

const idOf = (...parts) => failureId(parts);

function fixture(name) {
  const dir = path.join(here, "__fixtures__", "vitest-baseline");
  return {
    report: JSON.parse(readFileSync(path.join(dir, `${name}.report.json`), "utf8")),
    sidecar: JSON.parse(readFileSync(path.join(dir, `${name}.sidecar.json`), "utf8")),
  };
}

/** The decision logic of the first gate version (before the sidecar reporter): report only. */
function legacyExitCode(reportData, pins) {
  const failures = [];
  for (const file of reportData.testResults) {
    const rel = path.relative(repoRoot, file.name).split(path.sep).join("/");
    const failed = file.assertionResults.filter((item) => item.status === "failed");
    for (const item of failed) {
      failures.push({ id: `${rel}::${item.fullName}`, hash: hashFailureMessage((item.failureMessages ?? []).join("\n"), options) });
    }
    if (failed.length === 0 && file.status === "failed") {
      failures.push({ id: `${rel}::<file-level failure>`, hash: hashFailureMessage(file.message ?? "", options) });
    }
  }
  const legacyPins = new Map([...pins].map(([id, hashes]) => [id.replace(/^\["(.*?)","(.*)"\]$/, "$1::$2"), hashes]));
  const counted = failures.filter((item) => !item.id.endsWith("::<file-level failure>")).length;
  if (failures.length === 0 || counted !== reportData.numFailedTests) return 1;
  return failures.every((item) => legacyPins.get(item.id)?.has(item.hash)) ? 0 : 1;
}

test("a new failure in a test that passes at base blocks", () => {
  const pins = pinsFor([idOf("suite.test.ts", "known red"), "expected 1 to be 2"]);
  const verdict = evaluateFailedRun(
    report([failing("known red", "expected 1 to be 2"), failing("was green", "boom")]),
    cleanSidecar(),
    pins,
    options,
  );
  assert.equal(verdict.exitCode, 1);
  assert.match(verdict.lines.join("\n"), /BLOCK new failure: .*was green/);
});

test("the same known base failure (same id and message hash) does not block", () => {
  const pins = pinsFor([idOf("suite.test.ts", "known red"), "expected 1 to be 2"]);
  const verdict = evaluateFailedRun(report([failing("known red", "expected 1 to be 2")]), cleanSidecar(), pins, options);
  assert.equal(verdict.exitCode, 0);
  assert.match(verdict.lines.join("\n"), /WARN known base failure/);
});

test("a changed failure message in an already-red test blocks", () => {
  const pins = pinsFor([idOf("suite.test.ts", "known red"), "expected 1 to be 2"]);
  const verdict = evaluateFailedRun(report([failing("known red", "expected 1 to be 3")]), cleanSidecar(), pins, options);
  assert.equal(verdict.exitCode, 1);
  assert.match(verdict.lines.join("\n"), /BLOCK changed failure: .*known red/);
});

test("real Vitest shape, B1: a describe-level hook error next to a pinned red test blocks", () => {
  const { report: data, sidecar } = fixture("b1-hook-plus-pinned");
  const pins = pinsFor([idOf(`${PROBE}b1-hook-plus-pinned.test.ts`, "known red"), "Error: known base failure"]);
  assert.equal(data.numFailedTests, 1, "the real report counts only the pinned test");
  assert.equal(legacyExitCode(data, pins), 0, "the old gate passes this shape");
  const verdict = evaluateFailedRun(data, sidecar, pins, options);
  assert.equal(verdict.exitCode, 1);
  assert.match(verdict.lines.join("\n"), /BLOCK new failure: .*suite with hook.*<suite-error>/);
});

test("real Vitest shape, B2: two distinct hook-only causes are separate, never known by empty message", () => {
  const a = fixture("b2-hook-only-cause-a");
  const b = fixture("b2-hook-only-cause-b");
  const failuresA = extractFailures(a.report, a.sidecar, options).failures;
  const failuresB = extractFailures(b.report, b.sidecar, options).failures;
  assert.equal(failuresA.length, 1);
  assert.equal(failuresB.length, 1);
  assert.notEqual(failuresA[0].messageSha256, failuresB[0].messageSha256);
  assert.equal(a.report.testResults[0].message, "", "the real report message is empty");
  const oldIdA = `${PROBE}b2-hook-only-cause-a.test.ts::<file-level failure>`;
  assert.equal(
    legacyExitCode(a.report, new Map([[oldIdA, new Set([EMPTY_MESSAGE_SHA256])]])),
    0,
    "the old gate treats the empty-message hash as known",
  );
  // Even if someone pins the empty hash for the new id, it is refused or blocks.
  const forced = new Map([[failuresA[0].id, new Set([EMPTY_MESSAGE_SHA256])]]);
  assert.equal(evaluateFailedRun(a.report, a.sidecar, forced, options).exitCode, 1);
  // A pin made from the real cause A does not make cause B known.
  const pinA = new Map([[failuresA[0].id, new Set([failuresA[0].messageSha256])]]);
  assert.equal(evaluateFailedRun(a.report, a.sidecar, pinA, options).exitCode, 0);
  const moved = { ...b.sidecar, suiteErrors: b.sidecar.suiteErrors.map((e) => ({ ...e, file: a.sidecar.suiteErrors[0].file })) };
  assert.equal(evaluateFailedRun(a.report, moved, pinA, options).exitCode, 1);
});

test("real Vitest shape, B3: an unhandled error next to a pinned red test blocks", () => {
  const { report: data, sidecar } = fixture("b3-unhandled-plus-pinned");
  const pins = pinsFor([idOf(`${PROBE}b3-unhandled-plus-pinned.test.ts`, "known red"), "Error: known base failure"]);
  assert.equal(legacyExitCode(data, pins), 0, "the old gate passes this shape");
  assert.ok(sidecar.unhandledErrorCount > 0);
  const verdict = evaluateFailedRun(data, sidecar, pins, options);
  assert.equal(verdict.exitCode, 1);
  assert.match(verdict.lines.join("\n"), /unhandled error/);
});

test("real Vitest shape, control: only the pinned red test passes the gate", () => {
  const { report: data, sidecar } = fixture("known-red-only");
  const pins = pinsFor([idOf(`${PROBE}known-red-only.test.ts`, "known red"), "Error: known base failure"]);
  assert.equal(evaluateFailedRun(data, sidecar, pins, options).exitCode, 0);
});

test("a run that does not end with reason failed, or whose count is missing, blocks", () => {
  const pins = pinsFor([idOf("suite.test.ts", "known red"), "x"]);
  const base = report([failing("known red", "x")]);
  assert.equal(evaluateFailedRun(base, cleanSidecar({ reason: "interrupted" }), pins, options).exitCode, 1);
  assert.equal(evaluateFailedRun(base, cleanSidecar({ unhandledErrorCount: -1 }), pins, options).exitCode, 1);
  assert.equal(evaluateFailedRun({ ...base, numFailedTests: undefined }, cleanSidecar(), pins, options).exitCode, 1);
  assert.equal(evaluateFailedRun({ ...base, numFailedTests: 2 }, cleanSidecar(), pins, options).exitCode, 1);
  assert.equal(evaluateFailedRun(report([]), cleanSidecar(), new Map(), options).exitCode, 1);
});

test("ids are unambiguous and duplicate failure ids block", () => {
  assert.notEqual(idOf("f", "a b", "c"), idOf("f", "a", "b c"));
  assert.notEqual(
    extractFailures(report([failing("c", "m", ["a b"])]), cleanSidecar(), options).failures[0].id,
    extractFailures(report([failing("b c", "m", ["a"])]), cleanSidecar(), options).failures[0].id,
  );
  const twins = report([failing("same", "m"), failing("same", "m")]);
  const pins = pinsFor([idOf("suite.test.ts", "same"), "m"]);
  assert.equal(evaluateFailedRun(twins, cleanSidecar(), pins, options).exitCode, 1);
});

test("a failed file that neither the report nor the sidecar explains blocks", () => {
  const broken = { numFailedTests: 0, testResults: [{ name: path.join(repoRoot, "broken.test.ts"), status: "failed", message: "", assertionResults: [] }] };
  assert.equal(evaluateFailedRun(broken, cleanSidecar(), new Map(), options).exitCode, 1);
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
  const pins = pinsFor(["a", "m"]);
  const sample = (id, message) => ({ id, messageSha256: hashFailureMessage(message, options), emptyMessage: false });
  const result = classifyFailures([sample("a", "m"), sample("a", "n"), sample("b", "m")], pins);
  assert.equal(result.known.length, 1);
  assert.equal(result.changed.length, 1);
  assert.equal(result.added.length, 1);
});

test("an unreadable, malformed or missing baseline, report or sidecar fails closed", () => {
  const scratch = createEphemeralDir({ owner: "claude", purpose: "basegate" });
  const reportPath = path.join(scratch, "report.json");
  const sidecarPath = path.join(scratch, "sidecar.json");
  const baselinePath = path.join(scratch, "baseline.json");
  writeFileSync(reportPath, JSON.stringify(report([failing("t", "m")])));
  writeFileSync(sidecarPath, JSON.stringify(cleanSidecar()));
  const run = () => evaluateReportFile(reportPath, sidecarPath, baselinePath, options).exitCode;
  assert.equal(run(), 1, "missing baseline");
  writeFileSync(baselinePath, "{not json");
  assert.equal(run(), 1);
  writeFileSync(baselinePath, JSON.stringify({ version: 1, failures: [{ id: "a", messageSha256: "short" }] }));
  assert.throws(() => loadBaseline(baselinePath), BaselineGateError);
  writeFileSync(baselinePath, JSON.stringify({ version: 1, failures: [{ id: "a", messageSha256: EMPTY_MESSAGE_SHA256 }] }));
  assert.throws(() => loadBaseline(baselinePath), /empty message/);
  writeFileSync(baselinePath, JSON.stringify({ version: 1, failures: [] }));
  assert.equal(run(), 1, "no pin for the failure");
  writeFileSync(baselinePath, JSON.stringify({ version: 1, failures: [{ id: idOf("suite.test.ts", "t"), messageSha256: hashFailureMessage("m", options) }] }));
  assert.equal(run(), 0, "a pinned failure with a complete, clean sidecar is not blocked");
  writeFileSync(sidecarPath, "{broken");
  assert.equal(run(), 1, "unparseable sidecar");
  writeFileSync(sidecarPath, JSON.stringify(cleanSidecar()));
  writeFileSync(reportPath, "{broken");
  assert.equal(run(), 1, "unparseable report");
  assert.equal(evaluateReportFile(path.join(scratch, "none.json"), sidecarPath, baselinePath, options).exitCode, 1);
  assert.equal(evaluateReportFile(reportPath, path.join(scratch, "none.json"), baselinePath, options).exitCode, 1);
});

test("the sidecar reporter records suite errors, unhandled errors and the end reason", () => {
  const scratch = createEphemeralDir({ owner: "claude", purpose: "sidecar" });
  const target = path.join(scratch, "side.json");
  const previous = process.env.PAPERCLIP_VITEST_SIDECAR_FILE;
  process.env.PAPERCLIP_VITEST_SIDECAR_FILE = target;
  try {
    const file = {
      type: "suite", name: "f.test.ts", filepath: "/repo/f.test.ts", result: { errors: [{ name: "Error", message: "file hook" }] },
      tasks: [{ type: "suite", name: "d", result: { errors: [{ message: "describe hook" }] }, tasks: [{ type: "test", name: "t" }] }],
    };
    new BaselineSidecarReporter().onTestRunEnd([{ task: file }], [new Error("leak")], "failed");
    const out = JSON.parse(readFileSync(target, "utf8"));
    assert.equal(out.unhandledErrorCount, 1);
    assert.equal(out.reason, "failed");
    assert.deepEqual(out.suiteErrors.map((e) => [e.suitePath.join("/"), e.message]), [["", "Error: file hook"], ["d", "describe hook"]]);
  } finally {
    if (previous === undefined) delete process.env.PAPERCLIP_VITEST_SIDECAR_FILE;
    else process.env.PAPERCLIP_VITEST_SIDECAR_FILE = previous;
  }
});

test("the committed baseline file loads", () => {
  assert.ok(loadBaseline(path.join(here, "vitest-known-base-failures.json")) instanceof Map);
});
