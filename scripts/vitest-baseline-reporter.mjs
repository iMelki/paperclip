import { writeFileSync } from "node:fs";

/**
 * Sidecar reporter for the local-hook baseline gate (vitest-baseline-gate.mjs).
 *
 * Vitest's JSON reporter drops three things the gate needs: errors on describe and file
 * suites (hook failures, load errors), unhandled errors, and the run's end reason. This
 * reporter writes them to the file named by PAPERCLIP_VITEST_SIDECAR_FILE.
 */
export const SIDECAR_VERSION = 1;

function describeError(error) {
  const name = error?.name ? `${error.name}: ` : "";
  return `${name}${error?.message ?? ""}`;
}

function collectSuiteErrors(task, file, titles, out) {
  if (task.type !== "suite") return;
  const errors = Array.isArray(task.result?.errors) ? task.result.errors : [];
  errors.forEach((error, index) => {
    out.push({ file, suitePath: titles, index, message: describeError(error), stack: `${error?.stack ?? ""}` });
  });
  for (const child of task.tasks ?? []) {
    collectSuiteErrors(child, file, child.type === "suite" ? [...titles, child.name] : titles, out);
  }
}

export default class BaselineSidecarReporter {
  onTestRunEnd(testModules, unhandledErrors, reason) {
    const target = process.env.PAPERCLIP_VITEST_SIDECAR_FILE;
    if (!target) return;
    const suiteErrors = [];
    for (const testModule of testModules ?? []) {
      const task = testModule.task;
      if (task) collectSuiteErrors(task, `${task.filepath ?? testModule.moduleId ?? task.name}`, [], suiteErrors);
    }
    writeFileSync(target, `${JSON.stringify({
      version: SIDECAR_VERSION,
      reason: `${reason ?? ""}`,
      unhandledErrorCount: Array.isArray(unhandledErrors) ? unhandledErrors.length : -1,
      suiteErrors,
    })}\n`, "utf8");
  }
}
