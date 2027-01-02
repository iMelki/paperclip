import { afterEach, expect, it, vi } from "vitest";

const timeouts: number[] = [];
vi.mock("node:child_process", () => ({
  execFile: (_command: string, _args: string[], options: { timeout: number }, done: (error: null, output: object) => void) => {
    timeouts.push(options.timeout);
    done(null, { stdout: "", stderr: "" });
  },
}));

afterEach(() => {
  timeouts.length = 0;
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([["", 90_000], ["120000", 210_000]])("gives each build command and its hook the pause allowance %j", async (allowance, commandLimit) => {
  vi.stubEnv("PAPERCLIP_TEST_PAUSE_ALLOWANCE_MS", allowance);
  const { MAINTENANCE_RUNTIME_HOOK_TIMEOUT_MS, prepareMaintenanceRuntime } = await import("./runtime-build.js");
  await prepareMaintenanceRuntime();
  await prepareMaintenanceRuntime();
  expect(timeouts).toEqual([commandLimit, commandLimit]);
  expect(MAINTENANCE_RUNTIME_HOOK_TIMEOUT_MS).toBe(210_000 + commandLimit - 90_000);
});
