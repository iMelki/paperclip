import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { vi } from "vitest";
import { companies, createDb, pluginJobRuns, pluginJobs, plugins } from "@paperclipai/db";
import { createDeliveryWorkCoordinator } from "../../services/delivery-work-coordinator.js";
import { createPluginJobScheduler, type PluginJobSchedulerOptions } from "../../services/plugin-job-scheduler.js";
import { pluginJobStore } from "../../services/plugin-job-store.js";
import type { PluginWorkerManager } from "../../services/plugin-worker-manager.js";
import { startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";

export type RunJobParams = {
  companyId?: string;
  job: { jobKey: string; runId: string; trigger: string; scheduledAt: string; companyId?: string };
};

/** The real scheduler and job store on Postgres. Only the plugin worker is a fake. */
export async function createPluginJobSchedulerFixture() {
  const temporary = await startEmbeddedPostgresTestDatabase("plugin-company-jobs-");
  const db = createDb(temporary.connectionString, { maxConnections: 6 });
  const store = pluginJobStore(db);
  const companyIds = [randomUUID(), randomUUID(), randomUUID()].sort();
  await db.insert(companies).values(companyIds.map((id, index) => ({ id, name: `Company ${index}`, issuePrefix: `PJ${index}` })));
  let stopCurrent: (() => Promise<void>) | undefined;

  async function setup(input: {
    jobKey?: string;
    declaration?: { scope?: "company" | "instance"; dispatchScope?: "company" | "instance" };
    authorized?: string[];
    due?: boolean;
    options?: Partial<PluginJobSchedulerOptions>;
  } = {}) {
    const pluginId = randomUUID();
    const jobKey = input.jobKey ?? "sync.issues";
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: pluginId, version: "1.0.0",
      manifestJson: { jobs: [{ jobKey, displayName: "Sync", schedule: "0 * * * *", ...input.declaration }] } as never });
    const [job] = await db.insert(pluginJobs).values({ pluginId, jobKey, schedule: "0 * * * *", status: "active",
      nextRunAt: new Date(Date.now() + (input.due === false ? 3_600_000 : -1_000)) }).returning();
    const state = { authorized: [...(input.authorized ?? [])], running: true, registered: true };
    const events = new EventEmitter();
    const call = vi.fn<(pluginId: string, method: string, params: RunJobParams, timeoutMs: number) => Promise<unknown>>(async () => ({}));
    const workerManager = {
      isRunning: () => state.running,
      getWorker: () => state.registered ? events : undefined,
      getProactiveCompanyScopes: () => [...state.authorized],
      call,
    } as unknown as PluginWorkerManager;
    const errors: unknown[] = [];
    const scheduler = createPluginJobScheduler({ db, jobStore: store, workerManager, jobTimeoutMs: 5_000, ...input.options });
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true,
      onError: error => errors.push(error) });
    stopCurrent = async () => {
      await scheduler.stop();
      await coordinator.stop();
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    };
    const runs = () => db.select().from(pluginJobRuns).where(eq(pluginJobRuns.pluginId, pluginId)).orderBy(asc(pluginJobRuns.createdAt), asc(pluginJobRuns.companyId));
    return {
      pluginId, job: job!, scheduler, state, call, events, errors, runs,
      start: async () => { await scheduler.start(coordinator); await scheduler.registerPlugin(pluginId); },
      current: async () => (await store.getJobById(job!.id))!,
      companiesCalled: () => call.mock.calls.map(([, , params]) => params.companyId),
      settled: (count: number) => vi.waitFor(async () => {
        const rows = await runs();
        if (rows.length !== count || rows.some(row => ["pending", "queued", "running"].includes(row.status))
          || scheduler.diagnostics().activeJobCount !== 0) throw new Error(`Not settled: ${JSON.stringify(rows.map(row => row.status))}`);
        return rows;
      }, { timeout: 10_000, interval: 25 }),
    };
  }

  return {
    db, store, companyIds, setup,
    reset: async () => { await stopCurrent?.(); stopCurrent = undefined; },
    close: async () => { await db.$client.end({ timeout: 1 }); await temporary.cleanup(); },
    /** Make every later insert of a run for this company fail. */
    failRunInsertFor: async (companyId: string) => {
      await db.execute(sql.raw(`create function plugin_run_insert_failure() returns trigger language plpgsql as $$ begin if new.company_id = '${companyId}' then raise exception 'insert failed'; end if; return new; end $$`));
      await db.execute(sql`create trigger plugin_run_insert_failure before insert on plugin_job_runs for each row execute function plugin_run_insert_failure()`);
    },
    allowRunInserts: async () => {
      await db.execute(sql`drop trigger if exists plugin_run_insert_failure on plugin_job_runs`);
      await db.execute(sql`drop function if exists plugin_run_insert_failure()`);
    },
  };
}

export type PluginJobSchedulerFixture = Awaited<ReturnType<typeof createPluginJobSchedulerFixture>>;
