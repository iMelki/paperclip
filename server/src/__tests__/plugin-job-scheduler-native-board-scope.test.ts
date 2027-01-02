import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { GitHubProjectBoardSchedulerBridge } from "../services/plugin-github-project-board-scheduler-bridge.js";
import { MISSING_COMPANY_GRANT_BACKOFF_MS } from "../services/plugin-job-scheduler.js";
import { EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS, getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { createPluginJobSchedulerFixture, type PluginJobSchedulerFixture } from "./helpers/plugin-job-scheduler-fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const jobKey = "sync.github-project-board";

describe.skipIf(!support.supported)("the host-owned GitHub board job", () => {
  let f: PluginJobSchedulerFixture;
  let granted: string, other: string;
  beforeAll(async () => {
    f = await createPluginJobSchedulerFixture();
    [granted, other] = f.companyIds as [string, string];
  }, EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS);
  afterEach(async () => { await f.reset(); });
  afterAll(async () => { await f?.close(); });

  async function setup(grants: string[], authorized: string[]) {
    const run = vi.fn<(job: unknown, params: { companyId?: string }, timeoutMs: number, isCurrent: () => boolean) => Promise<unknown>>(async () => ({ status: "verified" }));
    const cancelPlugin = vi.fn();
    const bridge = { resolveDispatch: async () => ({ scope: "company" as const, companyIds: grants }), run, cancelPlugin } as unknown as GitHubProjectBoardSchedulerBridge;
    const t = await f.setup({ jobKey, declaration: { dispatchScope: "company" }, authorized, options: { nativeGitHubProjectBoard: bridge } });
    // The board import runs in the host, so it does not need a running plugin worker process.
    t.state.running = false;
    return { ...t, run, cancelPlugin };
  }

  it.each([["another company", true], ["nobody", false]])("runs for no one when the grant is for %s", async (_label, grantOther) => {
    const t = await setup(grantOther ? [other] : [], [granted]);
    await t.start();
    expect((await t.settled(1))[0]).toMatchObject({ companyId: null, status: "failed",
      error: expect.stringContaining("no company that is both granted and authorized") });
    expect(t.run).not.toHaveBeenCalled();
    expect(t.call).not.toHaveBeenCalled();
  });

  it("runs in the host, never in the plugin worker, for a company that is granted and authorized", async () => {
    const t = await setup([granted, other], [granted]);
    await t.start();
    expect((await t.settled(1))[0]).toMatchObject({ companyId: granted, status: "succeeded" });
    expect(t.run).toHaveBeenCalledOnce();
    expect(t.run.mock.calls[0]![1]).toMatchObject({ companyId: granted, job: { jobKey, companyId: granted, trigger: "schedule" } });
    expect(t.call).not.toHaveBeenCalled();
  });

  it("refuses to fall back to the worker when the host handler is missing", async () => {
    const t = await f.setup({ jobKey, declaration: { dispatchScope: "company" }, authorized: [granted] });
    await t.start();
    expect((await t.settled(1))[0]).toMatchObject({ companyId: null, status: "failed", error: expect.stringContaining("worker fallback refused") });
    expect(t.call).not.toHaveBeenCalled();
  });

  it("refuses manual and retry triggers", async () => {
    const t = await setup([granted], [granted]);
    t.state.registered = false;
    await t.start();
    await expect(t.scheduler.triggerJob(t.job.id)).rejects.toThrow("refuse manual and retry triggers");
    await expect(t.scheduler.triggerJob(t.job.id, "retry")).rejects.toThrow("refuse manual and retry triggers");
    expect(await t.runs()).toEqual([]);
  });

  it("stays due while the plugin worker is not registered", async () => {
    const t = await setup([granted], []);
    t.state.registered = false;
    await t.start();
    await t.scheduler.tick();
    expect(await t.runs()).toEqual([]);
    expect((await t.current()).nextRunAt).toEqual(t.job.nextRunAt);
    t.state.registered = true; t.state.authorized = [granted];
    await t.scheduler.tick();
    expect((await t.settled(1))[0]).toMatchObject({ companyId: granted, status: "succeeded" });
  });

  it("does not infer authority from a grant, and waits before trying again", async () => {
    const t = await setup([granted], []);
    const before = Date.now();
    await t.start();
    expect((await t.settled(1))[0]).toMatchObject({ companyId: null, status: "failed" });
    expect(t.run).not.toHaveBeenCalled();
    expect((await t.current()).nextRunAt!.getTime()).toBeGreaterThanOrEqual(before + MISSING_COMPANY_GRANT_BACKOFF_MS);
  });

  it.each([["its own company", true], ["an unrelated company", false]])("checks authority again when %s is removed during an import", async (_label, removeOwn) => {
    const t = await setup([granted], [granted, other]);
    let started!: () => void, resume!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    t.run.mockImplementation(async (_job, _params, _timeoutMs, isCurrent) => {
      expect(isCurrent()).toBe(true);
      started(); await gate;
      if (!isCurrent()) throw new Error("Company authorization changed before import");
    });
    await t.start(); await running;
    t.state.authorized = removeOwn ? [other] : [granted];
    resume();
    expect((await t.settled(1))[0]!.status).toBe(removeOwn ? "failed" : "succeeded");
  });

  it("stops an import when the plugin is unregistered", async () => {
    const t = await setup([granted], [granted]);
    let current!: () => boolean, resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    t.run.mockImplementation(async (_job, _params, _timeoutMs, isCurrent) => { current = isCurrent; await gate; });
    await t.start();
    await vi.waitFor(() => expect(t.run).toHaveBeenCalledOnce());
    await t.scheduler.unregisterPlugin(t.pluginId);
    expect(current()).toBe(false);
    expect(t.cancelPlugin).toHaveBeenCalledWith(t.pluginId);
    resume();
    expect((await t.settled(1))[0]!.status).toBe("cancelled");
  });
});
