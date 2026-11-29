import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Local-hook gate: block only on test failures that are NEW compared with the base.
 *
 * A base failure is pinned by its test id AND a SHA-256 of its normalized failure message.
 * A pinned failure only warns. A failure with an unpinned id is new and blocks. A failure
 * with a pinned id but another message hash is a changed failure and also blocks.
 * Anything this gate cannot read or understand blocks (fail closed).
 */

export const BASELINE_FILE_VERSION = 1;
export const DEFAULT_BASELINE_RELATIVE_PATH = "scripts/vitest-known-base-failures.json";
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const STACK_FRAME_PATTERN = /^\s*at\s.+$/gm;
const DURATION_PATTERN = /\b\d+(?:\.\d+)?\s?ms\b/g;

export class BaselineGateError extends Error {
  constructor(message, { cause } = {}) {
    super(message, { cause });
    this.name = "BaselineGateError";
  }
}

function toPosix(value) {
  return value.replace(/\\/g, "/");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pathVariants(dir) {
  if (!dir) return [];
  const resolved = path.resolve(dir);
  return [...new Set([resolved, toPosix(resolved)])];
}

/**
 * Normalize host noise out of a failure message so the same failure hashes the same on every
 * run of one host: colors, stack frames, durations, the repository root and the temp roots
 * (their random per-run folder names are collapsed). The words of the message stay, so a
 * different message still hashes differently.
 */
export function normalizeFailureMessage(message, { repoRoot, tmpDirs = [os.tmpdir()] } = {}) {
  let text = `${message ?? ""}`.replace(ANSI_PATTERN, "").replace(/\r\n?/g, "\n");
  text = text.replace(STACK_FRAME_PATTERN, "");
  const tmpRoots = tmpDirs.flatMap(pathVariants).filter(Boolean);
  for (const root of tmpRoots) {
    const pattern = new RegExp(`${escapeRegExp(root)}[\\\\/][^\\s'"\`)<>]*`, "gi");
    text = text.replace(pattern, "<tmp>");
  }
  for (const root of pathVariants(repoRoot)) {
    text = text.replace(new RegExp(escapeRegExp(root), "gi"), "<repo>");
  }
  text = text.replace(DURATION_PATTERN, "<ms>");
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
    .join("\n")
    .trim();
}

export function hashFailureMessage(message, options) {
  return createHash("sha256").update(normalizeFailureMessage(message, options), "utf8").digest("hex");
}

function repoRelative(file, repoRoot) {
  const relative = path.relative(repoRoot, file);
  return toPosix(relative.startsWith("..") || path.isAbsolute(relative) ? file : relative);
}

export const SIDECAR_VERSION = 1;
export const EMPTY_MESSAGE_SHA256 = createHash("sha256").update("", "utf8").digest("hex");
const SUITE_ERROR_MARK = "<suite-error>";

/** An id that names cannot confuse: a JSON array of the file and the title path. */
export function failureId(parts) {
  return JSON.stringify(parts);
}

function makeFailure(parts, message, options) {
  const normalized = normalizeFailureMessage(message, options);
  return {
    id: failureId(parts),
    suiteError: parts.includes(SUITE_ERROR_MARK),
    messageSha256: createHash("sha256").update(normalized, "utf8").digest("hex"),
    emptyMessage: normalized === "",
  };
}

/**
 * Collect every failure of one run: failed tests from the Vitest JSON report, and every
 * suite-level error (describe or file hook, load error) from the sidecar reporter. Each suite
 * error is its own failure with its own id. Returns { failures, problems }; any problem blocks.
 */
export function extractFailures(report, sidecar, { repoRoot, tmpDirs } = {}) {
  if (!report || typeof report !== "object" || !Array.isArray(report.testResults)) {
    throw new BaselineGateError("the Vitest JSON report has no testResults array");
  }
  if (!sidecar || sidecar.version !== SIDECAR_VERSION || !Array.isArray(sidecar.suiteErrors)) {
    throw new BaselineGateError("the sidecar reporter file is missing or has an unknown shape");
  }
  const options = { repoRoot, tmpDirs };
  const failures = [];
  const problems = [];
  const filesWithSuiteErrors = new Set();
  for (const item of sidecar.suiteErrors) {
    const file = repoRelative(`${item.file ?? ""}`, repoRoot);
    filesWithSuiteErrors.add(file);
    failures.push(makeFailure(
      [file, ...(item.suitePath ?? []), SUITE_ERROR_MARK, item.index ?? 0],
      item.message,
      options,
    ));
  }
  for (const fileResult of report.testResults) {
    const file = repoRelative(`${fileResult.name ?? ""}`, repoRoot);
    const assertions = Array.isArray(fileResult.assertionResults) ? fileResult.assertionResults : [];
    const failedAssertions = assertions.filter((item) => item.status === "failed");
    for (const item of failedAssertions) {
      const parts = [file, ...(item.ancestorTitles ?? []), item.title ?? item.fullName ?? ""];
      failures.push(makeFailure(parts, (item.failureMessages ?? []).join("\n"), options));
    }
    if (failedAssertions.length === 0 && fileResult.status === "failed" && !filesWithSuiteErrors.has(file)) {
      problems.push(`${file} failed but neither the report nor the sidecar explains why`);
    }
  }
  const seen = new Set();
  for (const failure of failures) {
    if (seen.has(failure.id)) problems.push(`duplicate failure id ${failure.id}`);
    seen.add(failure.id);
  }
  return { failures, problems };
}

export function loadBaseline(baselinePath) {
  if (!existsSync(baselinePath)) {
    throw new BaselineGateError(`known-failure baseline is missing: ${baselinePath}`);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch (cause) {
    throw new BaselineGateError(`known-failure baseline is not valid JSON: ${cause.message}`, { cause });
  }
  if (data?.version !== BASELINE_FILE_VERSION || !Array.isArray(data.failures)) {
    throw new BaselineGateError(
      `known-failure baseline must be {"version": ${BASELINE_FILE_VERSION}, "failures": [...]}`,
    );
  }
  const pins = new Map();
  for (const [index, entry] of data.failures.entries()) {
    if (typeof entry?.id !== "string" || entry.id === "" || !HASH_PATTERN.test(entry?.messageSha256 ?? "")) {
      throw new BaselineGateError(
        `known-failure baseline entry ${index} needs a non-empty id and a lowercase 64-hex messageSha256`,
      );
    }
    if (entry.messageSha256 === EMPTY_MESSAGE_SHA256) {
      throw new BaselineGateError(`known-failure baseline entry ${index} pins an empty message; that is never known`);
    }
    const hashes = pins.get(entry.id) ?? new Set();
    hashes.add(entry.messageSha256);
    pins.set(entry.id, hashes);
  }
  return pins;
}

/** Split failures into known (same id and hash), changed (known id, other hash) and new (unknown id). */
export function classifyFailures(failures, pins) {
  const known = [];
  const changed = [];
  const added = [];
  for (const failure of failures) {
    const hashes = pins.get(failure.id);
    if (failure.emptyMessage || !hashes) added.push(failure);
    else if (hashes.has(failure.messageSha256)) known.push(failure);
    else changed.push(failure);
  }
  return { known, changed, added, blocking: [...added, ...changed] };
}

/**
 * Decide the hook outcome for one failed Vitest run.
 * Exit 0 only when every failure is pinned, the report accounts for every failure Vitest
 * counted, there is no unhandled error, and the run ended with reason "failed".
 */
export function evaluateFailedRun(report, sidecar, pins, options = {}) {
  const { failures, problems } = extractFailures(report, sidecar, options);
  const lines = [];
  if (!Number.isInteger(report.numFailedTests)) problems.push("the report has no integer numFailedTests");
  else {
    const listed = failures.filter((item) => !item.suiteError).length;
    if (listed !== report.numFailedTests) {
      problems.push(`the report counts ${report.numFailedTests} failed test(s) but lists ${listed}`);
    }
  }
  if (sidecar.unhandledErrorCount !== 0) {
    problems.push(`Vitest reported ${sidecar.unhandledErrorCount} unhandled error(s)`);
  }
  if (sidecar.reason !== "failed") problems.push(`the run ended with reason "${sidecar.reason}", not "failed"`);
  if (failures.length === 0) problems.push("Vitest failed but nothing lists a failure");
  for (const problem of problems) lines.push(`[baseline-gate] BLOCK: ${problem}.`);
  const { known, changed, added } = classifyFailures(failures, pins);
  for (const item of known) {
    lines.push(`[baseline-gate] WARN known base failure (same message hash), not blocking: ${item.id}`);
  }
  for (const item of changed) {
    lines.push(
      `[baseline-gate] BLOCK changed failure: ${item.id} already fails at base, `
        + `but with a different message (sha256 ${item.messageSha256}).`,
    );
  }
  for (const item of added) {
    lines.push(
      `[baseline-gate] BLOCK new failure: ${item.id} `
        + (item.emptyMessage ? "(empty message; never treated as known)." : `(message sha256 ${item.messageSha256}).`),
    );
  }
  if (problems.length + changed.length + added.length > 0) {
    lines.push(
      `[baseline-gate] ${added.length} new, ${changed.length} changed failure(s) and ${problems.length} `
        + `integrity problem(s) block this run. ${known.length} known base failure(s) were tolerated.`,
    );
    return { exitCode: 1, lines };
  }
  lines.push(`[baseline-gate] Only ${known.length} known base failure(s); the run is not blocked.`);
  return { exitCode: 0, lines };
}

/** Read the report and sidecar and decide. Any read or parse problem blocks. */
export function evaluateReportFile(reportPath, sidecarPath, baselinePath, options = {}) {
  try {
    const pins = loadBaseline(baselinePath);
    for (const [label, file] of [["JSON report", reportPath], ["sidecar reporter file", sidecarPath]]) {
      if (!existsSync(file)) {
        return { exitCode: 1, lines: [`[baseline-gate] BLOCK: Vitest wrote no ${label} (it may have crashed).`] };
      }
    }
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
    return evaluateFailedRun(report, sidecar, pins, options);
  } catch (error) {
    return { exitCode: 1, lines: [`[baseline-gate] BLOCK: cannot evaluate failures: ${error.message}`] };
  }
}
