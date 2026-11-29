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

/** Collect every failed test, and every failed file that reported no test results, from a Vitest JSON report. */
export function extractFailures(report, { repoRoot, tmpDirs } = {}) {
  if (!report || typeof report !== "object" || !Array.isArray(report.testResults)) {
    throw new BaselineGateError("the Vitest JSON report has no testResults array");
  }
  const failures = [];
  for (const fileResult of report.testResults) {
    const file = repoRelative(`${fileResult.name ?? ""}`, repoRoot);
    const assertions = Array.isArray(fileResult.assertionResults) ? fileResult.assertionResults : [];
    const failedAssertions = assertions.filter((item) => item.status === "failed");
    for (const item of failedAssertions) {
      const title = item.fullName ?? [...(item.ancestorTitles ?? []), item.title].join(" ");
      const message = (item.failureMessages ?? []).join("\n");
      failures.push({
        id: `${file}::${title}`,
        messageSha256: hashFailureMessage(message, { repoRoot, tmpDirs }),
      });
    }
    // A file that failed to load (import error, hook failure) has no failed assertion.
    if (failedAssertions.length === 0 && fileResult.status === "failed") {
      failures.push({
        id: `${file}::<file-level failure>`,
        messageSha256: hashFailureMessage(fileResult.message ?? "", { repoRoot, tmpDirs }),
      });
    }
  }
  return failures;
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
    if (!hashes) added.push(failure);
    else if (hashes.has(failure.messageSha256)) known.push(failure);
    else changed.push(failure);
  }
  return { known, changed, added, blocking: [...added, ...changed] };
}

/**
 * Decide the hook outcome for one failed Vitest run.
 * Returns { exitCode, lines }. Exit 0 only when every failure is pinned and the report accounts
 * for all failures Vitest counted.
 */
export function evaluateFailedRun(report, pins, options = {}) {
  const failures = extractFailures(report, options);
  const lines = [];
  if (failures.length === 0) {
    lines.push("[baseline-gate] Vitest failed but its report lists no failed test. Blocking.");
    return { exitCode: 1, lines };
  }
  if (Number.isInteger(report.numFailedTests)
    && failures.filter((item) => !item.id.endsWith("::<file-level failure>")).length !== report.numFailedTests) {
    lines.push("[baseline-gate] The report failure count does not match the failed tests it lists. Blocking.");
    return { exitCode: 1, lines };
  }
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
    lines.push(`[baseline-gate] BLOCK new failure: ${item.id} (message sha256 ${item.messageSha256}).`);
  }
  if (changed.length + added.length > 0) {
    lines.push(
      `[baseline-gate] ${added.length} new and ${changed.length} changed failure(s) block this run. `
        + `${known.length} known base failure(s) were tolerated.`,
    );
    return { exitCode: 1, lines };
  }
  lines.push(`[baseline-gate] Only ${known.length} known base failure(s); the run is not blocked.`);
  return { exitCode: 0, lines };
}

/** Read the report and decide. Any read or parse problem blocks. */
export function evaluateReportFile(reportPath, baselinePath, options = {}) {
  try {
    const pins = loadBaseline(baselinePath);
    if (!existsSync(reportPath)) {
      return { exitCode: 1, lines: ["[baseline-gate] BLOCK: Vitest wrote no JSON report (it may have crashed)."] };
    }
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    return evaluateFailedRun(report, pins, options);
  } catch (error) {
    return { exitCode: 1, lines: [`[baseline-gate] BLOCK: cannot evaluate failures: ${error.message}`] };
  }
}
