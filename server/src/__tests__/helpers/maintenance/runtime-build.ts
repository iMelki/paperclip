import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { testTimeLimit } from "../../../../../scripts/ci/test-time-limit.mjs";

/** The time limit of a hook that prepares the runtime. */
export const MAINTENANCE_RUNTIME_HOOK_TIMEOUT_MS = testTimeLimit(210_000);

let ready: Promise<void> | undefined;
export function prepareMaintenanceRuntime() {
  ready ??= (async () => {
    const script = process.env.npm_execpath;
    const javascript = script && /\.[cm]?js$/i.test(script);
    const command = javascript ? process.execPath : script ?? "pnpm";
    const prefix = javascript ? [script!] : [];
    for (const args of [
      ["--filter", "@paperclipai/plugin-sdk", "ensure-build-deps"],
      ["--filter", "@paperclipai/paperclip-runner", "build:typescript"],
    ]) await promisify(execFile)(command, [...prefix, ...args], {
      cwd: fileURLToPath(new URL("../../../../..", import.meta.url)), env: process.env,
      timeout: testTimeLimit(90_000), maxBuffer: 8 * 1024 * 1024,
    });
  })();
  return ready;
}
