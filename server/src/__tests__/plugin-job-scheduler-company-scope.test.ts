import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MISSING_COMPANY_GRANT_BACKOFF_MS } from "../services/plugin-job-scheduler.js";
import { EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS, getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { createPluginJobSchedulerFixture, type PluginJobSchedulerFixture } from "./helpers/plugin-job-scheduler-fixture.js";

const support = await getEmbeddedPostgresTestSupport();

function timeoutError(workerSettled: Promise<void>) {
  return Object.assign(new Error('RPC call "runJob" timed out'), { code: -32002, workerSettled });
}

describe.skipIf(!support.supported)("plugin jobs run once per authorized company", () => {
  let f: PluginJobSchedulerFixture;
  let a: string, b: string, c: string;
  beforeAll(async () => {
    f = await createPluginJobSchedulerFixture();
    [a, b, c] = f.companyIds as [string, string, string];
  }, EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS);
  afterEach(async () => { await f.reset(); await f.allowRunInserts(); });
  afterAll(async () => { await f?.close(); });

  it.each([{ scope: "company" as const }, { dispatchScope: "company" as const }])("runs a %o job for each company with its own run", async (declaration) => {
    const t = await f.setup({ declaration, authorized: [b, a],
      options: "dispatchScope" in declaration ? { resolveJobDispatch: async () => ({ scope: "company", companyIds: [b, a] }) } : {} });
    await t.start();
    const rows = await t.settled(2);
    expect(rows.map(row => [row.companyId, row.status, row.trigger])).toEqual([[a, "succeeded", "schedule"], [b, "succeeded", "schedule"]]);
    expect(t.call.mock.calls.map(([, method, params]) => [method, params.companyId, params.job.companyId, params.job.runId]))
      .toEqual(rows.map(row => ["runJob", row.companyId, row.companyId, row.id]));
    expect(t.call.mock.calls[0]![2].job.scheduledAt).toBe(t.job.nextRunAt!.toISOString());
    expect((await t.current()).nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("runs an instance job once and unscoped, whatever companies are configured", async () => {
    const t = await f.setup({ authorized: [a, b] });
    await t.start();
    expect((await t.settled(1))[0]).toMatchObject({ companyId: null, status: "succeeded" });
    expect(t.call.mock.calls[0]![2]).not.toHaveProperty("companyId");
    expect(t.call.mock.calls[0]![2].job).not.toHaveProperty("companyId");
  });

  it("never runs a company job without an authorized company, and waits before trying again", async () => {
    const t = await f.setup({ declaration: { scope: "company" } });
    const before = Date.now();
    await t.start();
    const [row] = await t.settled(1);
    expect(row).toMatchObject({ companyId: null, status: "failed", error: expect.stringContaining("missing its authorized companies") });
    expect((await t.current()).nextRunAt!.getTime()).toBeGreaterThanOrEqual(before + MISSING_COMPANY_GRANT_BACKOFF_MS);
    // Authorizing a company later does not replay the missed run by itself.
    t.state.authorized = [a];
    await t.scheduler.tick();
    expect(t.call).not.toHaveBeenCalled();
    // An operator can run it at once.
    await t.scheduler.triggerJob(t.job.id);
    await t.settled(2);
    expect(t.companiesCalled()).toEqual([a]);
  });

  it("records a failed company lookup as one unscoped failure and moves the schedule on", async () => {
    const t = await f.setup({ options: { resolveJobDispatch: async () => { throw new Error("lookup unavailable"); } } });
    await t.start();
    expect((await t.settled(1))[0]).toMatchObject({ companyId: null, status: "failed", error: "lookup unavailable" });
    expect(t.call).not.toHaveBeenCalled();
    expect((await t.current()).nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("keeps the other companies running when one fails", async () => {
    const t = await f.setup({ declaration: { scope: "company" }, authorized: [a, b] });
    t.call.mockImplementation(async (_id, _method, params) => { if (params.companyId === a) throw new Error("token missing"); });
    await t.start();
    expect((await t.settled(2)).map(row => [row.companyId, row.status, row.error])).toEqual([[a, "failed", "token missing"], [b, "succeeded", null]]);
  });

  it("skips a company that lost its authorization while the batch was running", async () => {
    const t = await f.setup({ declaration: { scope: "company" }, authorized: [a, b] });
    t.call.mockImplementationOnce(async () => { t.state.authorized = [a]; });
    await t.start();
    expect((await t.settled(2))[1]).toMatchObject({ companyId: b, status: "failed", error: expect.stringContaining("no longer authorized") });
    expect(t.companiesCalled()).toEqual([a]);
  });

  it("starts nothing when one of the company runs cannot be recorded", async () => {
    const t = await f.setup({ declaration: { scope: "company" }, authorized: [a, b, c], due: false });
    await t.start();
    await f.failRunInsertFor(b);
    await expect(t.scheduler.triggerJob(t.job.id)).rejects.toThrow();
    expect(await t.runs()).toEqual([]);
    expect(t.call).not.toHaveBeenCalled();
    expect(t.scheduler.diagnostics().activeJobCount).toBe(0);
  });

  describe("manual and retry triggers", () => {
    it("returns one run per company, and refuses a second trigger meanwhile", async () => {
      const t = await f.setup({ declaration: { scope: "company" }, authorized: [a, b], due: false });
      await t.start();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      t.call.mockImplementationOnce(() => gate);
      const result = await t.scheduler.triggerJob(t.job.id);
      await expect(t.scheduler.triggerJob(t.job.id)).rejects.toThrow("already running");
      release();
      const rows = await t.settled(2);
      expect(result).toEqual({ runId: rows[0]!.id, jobId: t.job.id, runs: rows.map(row => ({ runId: row.id, companyId: row.companyId })) });
      expect(rows.map(row => row.trigger)).toEqual(["manual", "manual"]);
    });

    it("runs one named company, and refuses an unconfigured one or an instance job", async () => {
      const t = await f.setup({ declaration: { scope: "company" }, authorized: [a, b], due: false });
      await t.start();
      const result = await t.scheduler.triggerJob(t.job.id, "manual", { companyId: b });
      await t.settled(1);
      expect(result.runs).toEqual([{ runId: result.runId, companyId: b }]);
      await expect(t.scheduler.triggerJob(t.job.id, "manual", { companyId: c })).rejects.toThrow(/has not configured plugin/);
      await f.reset();
      const instance = await f.setup({ authorized: [a], due: false });
      await instance.start();
      await expect(instance.scheduler.triggerJob(instance.job.id, "manual", { companyId: a })).rejects.toThrow(/instance-scoped/);
      expect(await instance.runs()).toEqual([]);
    });

    it("retries only the company of the earlier run", async () => {
      const t = await f.setup({ declaration: { scope: "company" }, authorized: [a, b], due: false });
      await t.start();
      const failed = await f.store.createRun({ jobId: t.job.id, pluginId: t.pluginId, trigger: "manual", companyId: b });
      await f.store.completeRun(failed.id, { status: "failed" });
      await expect(t.scheduler.triggerJob(t.job.id, "retry")).rejects.toThrow(/original company/);
      await expect(t.scheduler.triggerJob(t.job.id, "retry", randomUUID())).rejects.toThrow("exact plugin job");
      await expect(t.scheduler.triggerJob(t.job.id, "retry", { retryRunId: failed.id, companyId: a })).rejects.toThrow("differs");
      const result = await t.scheduler.triggerJob(t.job.id, "retry", failed.id);
      await t.settled(2);
      expect(result.runs).toEqual([{ runId: result.runId, companyId: b }]);
      expect(t.companiesCalled()).toEqual([b]);
    });
  });

  describe("a company run that times out", () => {
    it("lets the worker finish before starting the next company", async () => {
      const events: string[] = [];
      let finish!: () => void;
      const handlerDone = new Promise<void>(resolve => { finish = resolve; });
      const t = await f.setup({ declaration: { scope: "company" }, authorized: [a, b] });
      t.call.mockImplementation(async (_id, _method, params) => {
        events.push(`start:${params.companyId}`);
        if (params.companyId !== a) return;
        setTimeout(() => { events.push(`finish:${a}`); finish(); }, 50);
        throw timeoutError(handlerDone);
      });
      await t.start();
      expect((await t.settled(2)).map(row => row.status)).toEqual(["failed", "succeeded"]);
      expect(events).toEqual([`start:${a}`, `finish:${a}`, `start:${b}`]);
    });

    it("cancels the remaining companies when the worker never finishes", async () => {
      const t = await f.setup({ declaration: { scope: "company" }, authorized: [a, b, c], options: { timedOutRunGraceMs: 30 } });
      t.call.mockRejectedValueOnce(timeoutError(new Promise<void>(() => undefined)));
      await t.start();
      const rows = await t.settled(3);
      expect(rows.map(row => row.status)).toEqual(["failed", "cancelled", "cancelled"]);
      expect(rows[1]!.error).toContain(`timed-out run ${rows[0]!.id} for company "${a}" was still running`);
      expect(t.companiesCalled()).toEqual([a]);
    });

    it("does not wait after the last company", async () => {
      const t = await f.setup({ declaration: { scope: "company" }, authorized: [a], options: { timedOutRunGraceMs: 60_000 } });
      t.call.mockRejectedValueOnce(timeoutError(new Promise<void>(() => undefined)));
      await t.start();
      expect((await t.settled(1))[0]!.status).toBe("failed");
    });
  });

  it("does not continue an old batch after the plugin is unregistered and registered again", async () => {
    const t = await f.setup({ declaration: { scope: "company" }, authorized: [a, b] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    t.call.mockImplementationOnce(() => gate);
    await t.start();
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    await t.scheduler.unregisterPlugin(t.pluginId);
    await t.scheduler.registerPlugin(t.pluginId);
    release();
    expect((await t.settled(2)).map(row => [row.companyId, row.status])).toEqual([[a, "cancelled"], [b, "cancelled"]]);
    expect(t.companiesCalled()).toEqual([a]);
  });
});
