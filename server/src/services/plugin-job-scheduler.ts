import { and, eq, inArray, sql } from "drizzle-orm";
import { pluginJobs, pluginJobRuns, type Db } from "@paperclipai/db";
import { pluginJobStore, type PluginJobStore } from "./plugin-job-store.js";
import { getTimedOutWorkerSettled, type PluginWorkerManager } from "./plugin-worker-manager.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { registerDeadlineWork } from "./deadline-work.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { parseCron, nextCronTick, validateCron } from "./cron.js";
import { trackIdleWork } from "./task-admission.js";
import { logger } from "../middleware/logger.js";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { selectPluginJobCompanies, type PluginJobDispatchPlan } from "./plugin-job-scope.js";
import { dispatchPluginJobBatch, type PluginJobRunOutcome, type ScopedPluginJobRun } from "./plugin-job-batch.js";
import { isNativeGitHubBoardJobKey, type GitHubProjectBoardSchedulerBridge } from "./plugin-github-project-board-scheduler-bridge.js";
import {
  SINGLETON_LEADER_SCOPES,
  type SingletonLeaderScope,
  type WithSingletonLeadershipOptions,
} from "./singleton-leader-lease.js";
import type { PaperclipProcessRole } from "./plugin-worker-topology.js";
import {
  currentControllerBootId,
  currentControllerProcessStamp,
} from "./controller-process-identity.js";
import {
  CONTROLLER_LEASE_FENCE_GRACE_MS,
  CONTROLLER_LEASE_TTL_MS,
  proveControllerInstance,
} from "./controller-instance-lease.js";

const PLUGIN_JOB_OWNER_LOG_PREFIX = "[controller:";
const PLUGIN_JOB_OWNER_LOG_SUFFIX = "]";

function formatPluginJobOwnerTag(bootId: string): string {
  return `${PLUGIN_JOB_OWNER_LOG_PREFIX}${bootId}${PLUGIN_JOB_OWNER_LOG_SUFFIX}`;
}

function extractPluginJobOwnerBootId(logs: unknown): string | null {
  if (!Array.isArray(logs)) return null;
  for (const entry of logs) {
    if (
      typeof entry === "string"
      && entry.startsWith(PLUGIN_JOB_OWNER_LOG_PREFIX)
      && entry.endsWith(PLUGIN_JOB_OWNER_LOG_SUFFIX)
    ) {
      const bootId = entry.slice(PLUGIN_JOB_OWNER_LOG_PREFIX.length, -PLUGIN_JOB_OWNER_LOG_SUFFIX.length).trim();
      if (bootId.length > 0) return bootId;
    }
  }
  return null;
}

function postgresErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof record.code === "string") return record.code;
  if (typeof record.cause?.code === "string") return record.cause.code;
  return undefined;
}

/** A job's schedule cannot be armed (invalid cron, or no future occurrence). */
export class PluginJobScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginJobScheduleError";
  }
}

/** Company-scoped job has no host-authorized company and must not run unscoped. */
export class PluginJobMissingAuthorizedCompaniesError extends Error {
  readonly remediation: string;

  constructor(pluginId: string, jobKey: string) {
    const remediation =
      "Save the plugin configuration for the intended company. Native board jobs also require their separate explicit company grant; configuration alone does not grant import authority.";
    super(
      `Plugin "${pluginId}" job "${jobKey}" is missing its authorized companies. Company job has no host-configured companies; nothing dispatched. ${remediation}`,
    );
    this.name = "PluginJobMissingAuthorizedCompaniesError";
    this.remediation = remediation;
  }
}

/** Delay before a company-scoped job with no authorized company is tried again. */
export const MISSING_COMPANY_GRANT_BACKOFF_MS = 6 * 60 * 60 * 1000;

type Job = typeof pluginJobs.$inferSelect;
type Trigger = "schedule" | "manual" | "retry";
type Coordinator = ReturnType<typeof createDeliveryWorkCoordinator>;

export interface PluginJobSchedulerLeaderGuard {
  withSingletonLeadership<T>(
    scope: SingletonLeaderScope,
    fn: () => Promise<T>,
    options?: WithSingletonLeadershipOptions,
  ): Promise<
    | { acquired: true; value: T }
    | { acquired: false; reason?: string }
  >;
}

export interface PluginJobDispatchGuard {
  processRole?: PaperclipProcessRole;
  leaderGuard?: PluginJobSchedulerLeaderGuard;
  leaderScope?: SingletonLeaderScope;
}

export interface PluginJobSchedulerOptions {
  isBackgroundWorkEnabled?: () => boolean;
  db: Db;
  jobStore: PluginJobStore;
  workerManager: PluginWorkerManager;
  tickIntervalMs?: number;
  jobTimeoutMs?: number;
  settlementTimeoutMs?: number;
  maxConcurrentJobs?: number;
  /** Optional singleton leader guard gating new scheduled job dispatches. */
  leaderGuard?: PluginJobSchedulerLeaderGuard;
  /** Singleton leader scope name (defaults to `"plugin_scheduled_jobs"`). */
  leaderScope?: SingletonLeaderScope;
  /** Optional process role (`"all" | "web" | "worker"`). `"web"` skips new scheduled dispatches. */
  processRole?: PaperclipProcessRole;
  /**
   * Fork: after a company's run times out, how long to wait for the worker's handler to
   * finish before giving up on the remaining companies (default: `jobTimeoutMs`).
   */
  timedOutRunGraceMs?: number;
  /** Fork: host-persisted manifest/config only. Omitted runs every job once, unscoped. */
  resolveJobDispatch?: (pluginId: string, jobKey: string) => Promise<PluginJobDispatchPlan>;
  /** Fork: reserved host-only board jobs; an absent handler never authorizes the worker. */
  nativeGitHubProjectBoard?: GitHubProjectBoardSchedulerBridge;
}
export interface TriggerJobOptions {
  /** Run a company-scoped job for this one configured company only. */
  companyId?: string | null;
  /** Retry the company of this earlier failed or cancelled run of the same job. */
  retryRunId?: string;
}
/** `runId` is the first run; `runs` lists every company's run. */
export interface TriggerJobResult { runId: string; jobId: string; runs?: Array<{ runId: string; companyId: string | null }> }
export interface SchedulerDiagnostics {
  running: boolean;
  activeJobCount: number;
  activeJobIds: string[];
  tickCount: number;
  lastTickAt: string | null;
}
export interface PluginJobScheduler {
  start(coordinator: Coordinator): Promise<void>;
  stop(): Promise<void>;
  registerPlugin(pluginId: string): Promise<void>;
  unregisterPlugin(pluginId: string): Promise<void>;
  /** Fork: resume a job, arming its schedule in the same write. A missed run is not replayed. */
  activateJob(jobId: string): Promise<void>;
  /** Fork: arm an active job stuck without a next run. Never resumes a paused job. */
  repairActiveJob(jobId: string): Promise<boolean>;
  triggerJob(jobId: string, trigger?: "manual" | "retry", retryRunIdOrOptions?: string | TriggerJobOptions): Promise<TriggerJobResult>;
  tick(signal?: AbortSignal): Promise<void>;
  diagnostics(): SchedulerDiagnostics;
  /**
   * Configures singleton leadership / process-role gating for new scheduled
   * job dispatches without blocking retries of this process's own in-memory
   * `pendingSettlements`.
   */
  setDispatchGuard?(guard: PluginJobDispatchGuard | null): void;
}

function nextCron(schedule: string, now: Date): Date | null {
  return schedule && !validateCron(schedule) ? nextCronTick(parseCron(schedule), now) : null;
}

export function createPluginJobScheduler(options: PluginJobSchedulerOptions): PluginJobScheduler {
  const { db, jobStore, workerManager, tickIntervalMs = 30_000,
    jobTimeoutMs = 5 * 60_000, settlementTimeoutMs = 30_000, maxConcurrentJobs = 10,
    nativeGitHubProjectBoard, timedOutRunGraceMs = jobTimeoutMs } = options;
  const log = logger.child({ service: "plugin-job-scheduler" });
  let dispatchGuard: PluginJobDispatchGuard | null =
    options.leaderGuard || options.processRole
      ? {
          leaderGuard: options.leaderGuard,
          leaderScope: options.leaderScope,
          processRole: options.processRole,
        }
      : null;
  const activeJobs = new Set<string>();
  const pendingSettlements = new Map<string, { persist: () => Promise<void>; running?: Promise<void> }>();
  const inFlight = new Set<Promise<unknown>>();
  const subscriptions = new Map<string, () => void>();
  const unregistered = new Set<string>();
  /** Fork: re-registering a plugin must not revive a company batch that unregistering stopped. */
  const unregisterEpochs = new Map<string, number>();
  let worker: ReturnType<typeof registerDeadlineWork> | undefined;
  let running = false;
  let next: number | null = null;
  let tickCount = 0;
  let lastTickAt: Date | null = null;
  let ticking: Promise<void> | undefined;
  const canRun = () => running && options.isBackgroundWorkEnabled?.() !== false;

  function track<T>(promise: Promise<T>): Promise<T> {
    const tracked = trackIdleWork(promise);
    inFlight.add(tracked);
    void tracked.then(() => inFlight.delete(tracked), () => inFlight.delete(tracked));
    return tracked;
  }

  async function settle(jobId: string) {
    const entry = pendingSettlements.get(jobId);
    if (!entry) return;
    entry.running ??= entry.persist().finally(() => { entry.running = undefined; });
    await entry.running;
    if (pendingSettlements.get(jobId) === entry) pendingSettlements.delete(jobId);
  }

  // ---- Fork: one run per authorized company, and the host-owned GitHub board job ----

  /** A board job runs in the host, but only once its worker handle carries the authorized companies. */
  function isHostReady(job: Job): boolean {
    return isNativeGitHubBoardJobKey(job.jobKey)
      ? Boolean(workerManager.getWorker(job.pluginId))
      : workerManager.isRunning(job.pluginId);
  }

  async function resolveDispatchPlan(job: Job): Promise<PluginJobDispatchPlan> {
    const authorized = () => [...workerManager.getProactiveCompanyScopes(job.pluginId)].sort();
    if (isNativeGitHubBoardJobKey(job.jobKey)) {
      if (!nativeGitHubProjectBoard) throw new Error("Native GitHub board scheduler handler is unavailable; worker fallback refused");
      const plan = await nativeGitHubProjectBoard.resolveDispatch(job.pluginId, job.jobKey);
      // A grant is not a second source of authority: the company must also be host-authorized.
      const allowed = new Set(authorized());
      const companyIds = plan.companyIds.filter(companyId => allowed.has(companyId));
      if (companyIds.length === 0) throw new Error(`Plugin "${job.pluginId}" job "${job.jobKey}" has no company that is both granted and authorized`);
      return { ...plan, companyIds };
    }
    const plan = await options.resolveJobDispatch?.(job.pluginId, job.jobKey) ?? { scope: "instance" as const, companyIds: [] };
    if (plan.scope === "company" || await jobStore.getJobDeclarationScope(job.pluginId, job.jobKey) !== "company") return plan;
    return { scope: "company", companyIds: authorized() };
  }

  /** Companies to run for, or `[null]` for one unscoped run. */
  async function planCompanies(job: Job, trigger: Trigger, companyId?: string): Promise<Array<string | null>> {
    const companyScoped = isNativeGitHubBoardJobKey(job.jobKey)
      || await jobStore.getJobDeclarationScope(job.pluginId, job.jobKey) === "company";
    // Stored configuration cannot stand in for an absent runtime authorization.
    if (companyScoped && workerManager.getProactiveCompanyScopes(job.pluginId).length === 0) {
      throw new PluginJobMissingAuthorizedCompaniesError(job.pluginId, job.jobKey);
    }
    return selectPluginJobCompanies(await resolveDispatchPlan(job), trigger, companyId);
  }

  /** A scheduled job that may not start leaves one failed unscoped run, and its schedule still advances. */
  async function recordRefusedSchedule(job: Job, refusal: unknown) {
    const error = refusal instanceof Error ? refusal.message : String(refusal);
    log.error({ jobId: job.id, pluginId: job.pluginId, err: refusal }, "plugin job was not dispatched");
    const at = new Date();
    const missingCompanies = refusal instanceof PluginJobMissingAuthorizedCompaniesError;
    pendingSettlements.set(job.id, { persist: () => db.transaction(async tx => {
      await tx.execute(sql`select set_config('statement_timeout', ${String(settlementTimeoutMs)}, true)`);
      const [current] = await tx.select().from(pluginJobs).where(eq(pluginJobs.id, job.id)).for("update");
      if (!current || current.status !== "active" || unregistered.has(job.pluginId) || current.schedule !== job.schedule
        || current.nextRunAt?.getTime() !== job.nextRunAt?.getTime()) return;
      const store = pluginJobStore(tx);
      const diagnostic = await store.createRun({ jobId: job.id, pluginId: job.pluginId, trigger: "schedule" });
      await store.completeRun(diagnostic.id, { status: "failed", error, durationMs: 0 });
      if (missingCompanies) {
        await store.updateRunTimestamps(job.id, current.lastRunAt ?? at, new Date(at.getTime() + MISSING_COMPANY_GRANT_BACKOFF_MS));
      } else {
        await store.updateRunTimestamps(job.id, at, nextCron(current.schedule, at));
      }
    }) });
    try { await settle(job.id); }
    finally { activeJobs.delete(job.id); worker?.wake(); }
  }

  async function waitForTimedOutHandler(err: unknown, run: ScopedPluginJobRun): Promise<string | null | undefined> {
    const workerSettled = getTimedOutWorkerSettled(err);
    if (!workerSettled) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timedOutRunGraceMs); });
    try {
      if (await Promise.race([workerSettled.then(() => true as const), expired])) return null;
    } finally { clearTimeout(timer); }
    return `Not started: the timed-out run ${run.id} for company "${run.companyId}" was still running in the worker ${timedOutRunGraceMs}ms after its timeout`;
  }

  async function executeForCompanies(job: Job, runs: ScopedPluginJobRun[], trigger: Trigger, epoch: number) {
    const startedAt = Date.now();
    const native = isNativeGitHubBoardJobKey(job.jobKey);
    const isCurrent = () => !unregistered.has(job.pluginId) && (unregisterEpochs.get(job.pluginId) ?? 0) === epoch;
    const outcomes = new Map<string, PluginJobRunOutcome>();
    let batchError: string | undefined;
    try {
      await dispatchPluginJobBatch({ jobKey: job.jobKey, trigger, timeoutMs: jobTimeoutMs,
        scheduledAt: (trigger === "schedule" ? job.nextRunAt! : new Date()).toISOString() }, runs, {
        isCurrent,
        isWorkerRunning: () => isHostReady(job),
        isCompanyAuthorized: async companyId => {
          const plan = await resolveDispatchPlan(job);
          return plan.scope === "company" && plan.companyIds.includes(companyId);
        },
        markRunning: runId => jobStore.markRunning(runId),
        completeRun: async (runId, outcome) => {
          outcomes.set(runId, outcome);
          // Show each company's result at once. The settlement below repeats a write that fails here.
          await jobStore.completeRun(runId, outcome).catch(err => log.warn({ err, jobId: job.id, runId }, "plugin job completion deferred"));
        },
        call: (params, timeoutMs) => {
          if (!native) return workerManager.call(job.pluginId, "runJob", params, timeoutMs);
          if (!nativeGitHubProjectBoard) throw new Error("Native board handler disappeared; worker fallback refused");
          const companyId = params.companyId;
          return nativeGitHubProjectBoard.run(job, params, timeoutMs, () => isCurrent() && typeof companyId === "string"
            && workerManager.getProactiveCompanyScopes(job.pluginId).includes(companyId));
        },
        isTimeout: err => typeof err === "object" && err !== null && "code" in err && err.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT,
        awaitTimedOutHandler: waitForTimedOutHandler,
      });
    } catch (err) {
      batchError = err instanceof Error ? err.message : String(err);
      log.error({ jobId: job.id, runIds: runs.map(run => run.id), err }, "plugin job failed");
    }
    const durationMs = Date.now() - startedAt;
    await finish(job, trigger, runs.map(run => ({ runId: run.id, outcome: outcomes.get(run.id)
      ?? (batchError === undefined
        ? { status: "cancelled" as const, error: "Plugin unregistered", durationMs }
        : { status: "failed" as const, error: batchError, durationMs }) })));
  }

  async function execute(job: Job, runId: string, trigger: Trigger) {
    const startedAt = Date.now();
    let error: string | undefined;
    try {
      await jobStore.markRunning(runId);
      await workerManager.call(job.pluginId, "runJob", {
        job: { jobKey: job.jobKey, runId, trigger,
          scheduledAt: (trigger === "schedule" ? job.nextRunAt! : new Date()).toISOString() },
      }, jobTimeoutMs);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      log.error({ jobId: job.id, runId, err }, "plugin job failed");
    }
    await finish(job, trigger, [{ runId, outcome: { status: error === undefined ? "succeeded" : "failed", error,
      durationMs: Date.now() - startedAt } }]);
  }

  /** Persist the results and move the schedule on, retrying until the database accepts them. */
  async function finish(job: Job, trigger: Trigger, results: Array<{ runId: string; outcome: PluginJobRunOutcome }>) {
    const finishedAt = new Date();
    pendingSettlements.set(job.id, { persist: () => db.transaction(async tx => {
      await tx.execute(sql`select set_config('statement_timeout', ${String(settlementTimeoutMs)}, true)`);
      const store = pluginJobStore(tx);
      for (const { runId, outcome } of results) await store.completeRun(runId, outcome);
      if (trigger === "schedule") {
        const [current] = await tx.select().from(pluginJobs).where(eq(pluginJobs.id, job.id)).for("update");
        if (current && current.schedule === job.schedule && current.nextRunAt?.getTime() === job.nextRunAt?.getTime()) {
          await store.updateRunTimestamps(job.id, finishedAt, nextCron(current.schedule, finishedAt));
        }
      }
    }) });
    try { await settle(job.id); }
    finally { activeJobs.delete(job.id); worker?.wake(); }
  }

  async function dispatch(job: Job, trigger: Trigger, signal?: AbortSignal, companyId?: string): Promise<TriggerJobResult | null> {
    // Reserve synchronously at the one dispatch boundary. A refresh may have
    // yielded since filtering its snapshot; it cannot borrow a manual run's slot.
    if (activeJobs.has(job.id) || pendingSettlements.has(job.id)) {
      if (trigger !== "schedule") throw new Error(`Job "${job.jobKey}" is already running`);
      return null;
    }
    if (trigger === "schedule" && activeJobs.size >= maxConcurrentJobs) return null;
    activeJobs.add(job.id);
    const deferred = (err: unknown) => { log.error({ err, jobId: job.id }, "plugin job settlement deferred"); worker?.wake(); };
    const epoch = unregisterEpochs.get(job.pluginId) ?? 0;
    try {
      let companies: Array<string | null>;
      try { companies = await planCompanies(job, trigger, companyId); }
      catch (err) {
        if (trigger !== "schedule") throw err;
        void track(recordRefusedSchedule(job, err)).catch(deferred);
        return null;
      }
      const runs = await db.transaction(async tx => {
        const [current] = await tx.select().from(pluginJobs).where(eq(pluginJobs.id, job.id)).for("update");
        if (!current || current.status !== "active" || signal?.aborted || !canRun() || unregistered.has(job.pluginId)
          || !isHostReady(job)) return null;
        if (trigger === "schedule" && (current.schedule !== job.schedule
          || current.nextRunAt?.getTime() !== job.nextRunAt?.getTime())) return null;
        const [outstanding] = await tx.select({ id: pluginJobRuns.id }).from(pluginJobRuns).where(and(
          eq(pluginJobRuns.jobId, job.id), inArray(pluginJobRuns.status, ["pending", "queued", "running"]),
        )).limit(1);
        if (outstanding) return null;
        const ownerStamp = currentControllerProcessStamp();
        const created: ScopedPluginJobRun[] = [];
        for (const company of companies) {
          const run = await pluginJobStore(tx).createRun({
            jobId: job.id,
            pluginId: job.pluginId,
            companyId: company,
            trigger,
            logs: [formatPluginJobOwnerTag(ownerStamp.bootId)],
          });
          created.push({ id: run.id, companyId: company });
        }
        return created;
      });
      if (!runs) {
        activeJobs.delete(job.id);
        worker?.wake();
        if (trigger !== "schedule") throw new Error(`Job "${job.jobKey}" is no longer available`);
        return null;
      }
      const completion = track(runs[0]!.companyId === null
        ? execute(job, runs[0]!.id, trigger)
        : executeForCompanies(job, runs, trigger, epoch));
      void completion.catch(deferred);
      return { runId: runs[0]!.id, jobId: job.id, runs: runs.map(run => ({ runId: run.id, companyId: run.companyId })) };
    } catch (err) { activeJobs.delete(job.id); throw err; }
  }

  async function recoverStrandedRuns(
    blocked: Set<string>,
    signal?: AbortSignal,
  ): Promise<number | null> {
    const foreignOutstandingJobIds = [...blocked].filter(
      jobId => !activeJobs.has(jobId) && !pendingSettlements.has(jobId),
    );
    if (foreignOutstandingJobIds.length === 0) return null;

    const localBootId = currentControllerBootId();
    const failoverDelayMs = Math.min(
      tickIntervalMs,
      Math.max(1_000, CONTROLLER_LEASE_TTL_MS + CONTROLLER_LEASE_FENCE_GRACE_MS),
    );
    const staleRows = await db.select({
      id: pluginJobRuns.id,
      jobId: pluginJobRuns.jobId,
      logs: pluginJobRuns.logs,
      companyId: pluginJobRuns.companyId,
      startedAt: pluginJobRuns.startedAt,
      createdAt: pluginJobRuns.createdAt,
      ageMs: sql<number>`extract(epoch from (now() - greatest(coalesce(${pluginJobRuns.startedAt}, ${pluginJobRuns.createdAt}), ${pluginJobRuns.createdAt}))) * 1000`,
    }).from(pluginJobRuns).where(and(
      inArray(pluginJobRuns.jobId, foreignOutstandingJobIds),
      inArray(pluginJobRuns.status, ["pending", "queued", "running"]),
    ));

    let failoverRecheckAt: number | null = null;
    const stillLiveJobIds = new Set<string>();
    let abortedRecovery = false;
    for (const run of staleRows) {
      if (!canRun() || signal?.aborted) {
        abortedRecovery = true;
        break;
      }
      if (activeJobs.has(run.jobId) || pendingSettlements.has(run.jobId)) {
        stillLiveJobIds.add(run.jobId);
        continue;
      }
      const ownerBootId = extractPluginJobOwnerBootId(run.logs);
      const touchedAt = run.startedAt && run.startedAt > run.createdAt
        ? run.startedAt
        : run.createdAt;
      const ageMs = Number(run.ageMs);
      // Fork: a company batch may also wait for a timed-out company's handler to finish.
      const executionWindowMs = jobTimeoutMs + settlementTimeoutMs + (run.companyId === null ? 0 : timedOutRunGraceMs);
      const unprovenOwnerTimeoutMs = Math.max(CONTROLLER_LEASE_TTL_MS + CONTROLLER_LEASE_FENCE_GRACE_MS, executionWindowMs);
      let ownerDead = false;
      let recheckAt: number | null = null;
      if (ownerBootId && ownerBootId !== localBootId) {
        let proof: Awaited<ReturnType<typeof proveControllerInstance>> | "error";
        try {
          proof = await proveControllerInstance(db, ownerBootId, touchedAt);
        } catch (err) {
          log.warn(
            { err, jobId: run.jobId, runId: run.id, ownerBootId },
            "failed to prove plugin job owner controller instance",
          );
          proof = "error";
        }
        if (proof === "stopped" || proof === "fenced") {
          ownerDead = true;
        } else if (proof === null || proof === "expired") {
          // An unrecorded or unfenced ("expired") owner is not proven dead
          // (for example when leases are disabled or a peer could not fence it).
          // Wait for the full execution + settlement window before reaping.
          ownerDead = Number.isFinite(ageMs) && ageMs >= unprovenOwnerTimeoutMs;
          if (!ownerDead) {
            const observedAgeMs = Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0;
            const remainingMs = Math.max(1_000, Math.ceil(unprovenOwnerTimeoutMs - observedAgeMs));
            recheckAt = Date.now() + (proof === "expired" ? Math.min(failoverDelayMs, remainingMs) : remainingMs);
          }
        } else {
          recheckAt = Date.now() + failoverDelayMs;
        }
      } else {
        ownerDead = Number.isFinite(ageMs) && ageMs >= executionWindowMs;
      }
      if (!ownerDead) {
        stillLiveJobIds.add(run.jobId);
        if (recheckAt !== null) {
          failoverRecheckAt = failoverRecheckAt === null ? recheckAt : Math.min(failoverRecheckAt, recheckAt);
        }
        continue;
      }
      let outcome: "recovered" | "already_settled" | "local_active" | "lock_contended";
      try {
        outcome = await db.transaction(async tx => {
          await tx.execute(sql`select set_config('statement_timeout', ${String(settlementTimeoutMs)}, true)`);
          const [current] = await tx
            .select()
            .from(pluginJobRuns)
            .where(eq(pluginJobRuns.id, run.id))
            .for("update", { noWait: true });
          if (!current || !["pending", "queued", "running"].includes(current.status)) {
            return "already_settled" as const;
          }
          if (activeJobs.has(current.jobId) || pendingSettlements.has(current.jobId)) {
            return "local_active" as const;
          }
          await pluginJobStore(tx).completeRun(current.id, {
            status: "failed",
            error: "Plugin job owner terminated before completion",
            durationMs: current.startedAt ? Math.max(0, Date.now() - current.startedAt.getTime()) : null,
          });
          return "recovered" as const;
        });
      } catch (err) {
        const code = postgresErrorCode(err);
        if (code === "55P03" || code === "57014") {
          log.warn(
            { err, jobId: run.jobId, runId: run.id, ownerBootId, code },
            "deferred stranded plugin job run recovery due to lock contention or timeout",
          );
          outcome = "lock_contended";
        } else {
          throw err;
        }
      }
      if (outcome === "local_active") {
        stillLiveJobIds.add(run.jobId);
      } else if (outcome === "lock_contended") {
        stillLiveJobIds.add(run.jobId);
        const retryAt = Date.now() + failoverDelayMs;
        failoverRecheckAt = failoverRecheckAt === null ? retryAt : Math.min(failoverRecheckAt, retryAt);
      } else if (outcome === "recovered") {
        log.warn(
          { jobId: run.jobId, runId: run.id, ownerBootId },
          "recovered stranded plugin job run from dead controller",
        );
      }
    }
    if (!abortedRecovery) {
      for (const jobId of foreignOutstandingJobIds) {
        if (!stillLiveJobIds.has(jobId)) {
          blocked.delete(jobId);
        }
      }
    }
    return failoverRecheckAt;
  }

  async function refresh(signal?: AbortSignal) {
    // Always retry local in-memory completion settlements first, even if this
    // process has lost singleton leadership or switched roles: the new leader
    // does not hold this process's in-memory settlement closures, so blocking
    // settlements here would leave finished runs stuck in 'running'.
    const settlements = await Promise.allSettled([...pendingSettlements.keys()].map(settle));
    const settlementFailure = settlements.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );

    if (dispatchGuard?.processRole === "web") {
      next = null;
      if (settlementFailure) throw settlementFailure.reason;
      return;
    }

    const scanAndDispatch = async (): Promise<PromiseRejectedResult | undefined> => {
      const jobs = await db.select().from(pluginJobs).where(eq(pluginJobs.status, "active"));
      const runnable = jobs.filter(job => !unregistered.has(job.pluginId) && isHostReady(job)
        && !activeJobs.has(job.id) && !pendingSettlements.has(job.id) && job.schedule && !validateCron(job.schedule));
      const outstanding = runnable.length === 0 ? [] : await db.select({ jobId: pluginJobRuns.jobId })
        .from(pluginJobRuns).where(and(inArray(pluginJobRuns.jobId, runnable.map(job => job.id)),
          inArray(pluginJobRuns.status, ["pending", "queued", "running"])));
      const blocked = new Set(outstanding.map(run => run.jobId));
      const now = new Date();
      // Recover stranded in-flight runs whose owning controller was stopped or
      // fenced before settlement. Only queries when foreign outstanding rows
      // exist for jobs not currently active in this process (zero cost when idle).
      const failoverRecheckAt = await recoverStrandedRuns(blocked, signal);
      const dispatches: Promise<unknown>[] = [];
      next = failoverRecheckAt;
      for (const job of runnable) {
        if (!canRun() || signal?.aborted) break;
        if (blocked.has(job.id) || activeJobs.has(job.id) || pendingSettlements.has(job.id)) continue;
        if (!job.nextRunAt) {
          const deadline = nextCron(job.schedule, now);
          if (!deadline) continue;
          await db.transaction(async tx => {
            const [current] = await tx.select().from(pluginJobs).where(eq(pluginJobs.id, job.id)).for("update");
            if (current && current.nextRunAt === null && current.schedule === job.schedule && current.status === "active") {
              await pluginJobStore(tx).updateRunTimestamps(job.id, current.lastRunAt ?? new Date(0), deadline);
            }
          });
          job.nextRunAt = deadline;
        }
        const at = job.nextRunAt.getTime();
        if (at <= now.getTime() && activeJobs.size < maxConcurrentJobs) {
          dispatches.push(dispatch(job, "schedule", signal));
        } else if (activeJobs.size < maxConcurrentJobs) {
          next = next === null ? at : Math.min(next, at);
        }
      }
      const results = await Promise.allSettled(dispatches);
      return results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
    };

    let dispatchFailure: PromiseRejectedResult | undefined;
    const leaderGuard = dispatchGuard?.leaderGuard;
    if (leaderGuard) {
      const leaderScope = dispatchGuard?.leaderScope ?? SINGLETON_LEADER_SCOPES.pluginScheduledJobs;
      const guarded = await leaderGuard.withSingletonLeadership(
        leaderScope,
        scanAndDispatch,
        { requireElectedLeader: true },
      );
      if (!guarded.acquired) {
        // Temporary lock contention on an elected leader retains a retry
        // deadline so future scheduled ticks are never lost; genuine non-leader
        // states (`peer_is_leader`, `boot_stopped`, `boot_fenced`,
        // `role_ineligible`, `disarmed`) clear `next` so followers stay quiet.
        next = guarded.reason === "lock_contended" ? Date.now() + tickIntervalMs : null;
      } else {
        dispatchFailure = guarded.value;
      }
    } else {
      dispatchFailure = await scanAndDispatch();
    }

    if (settlementFailure) throw settlementFailure.reason;
    if (dispatchFailure) throw dispatchFailure.reason;
  }

  async function retriedCompany(job: Job, trigger: Trigger, priorRunId: string): Promise<string | undefined> {
    if (trigger !== "retry") throw new Error("A prior run ID is only accepted for retry dispatch");
    const priorRun = await jobStore.getRunById(priorRunId);
    if (!priorRun || priorRun.jobId !== job.id || priorRun.pluginId !== job.pluginId
      || !["failed", "cancelled"].includes(priorRun.status)) {
      throw new Error("Retry requires a failed or cancelled run of this exact plugin job");
    }
    return priorRun.companyId ?? undefined;
  }

  function nextRunOrThrow(job: Job): Date {
    const validationError = validateCron(job.schedule);
    if (validationError) throw new PluginJobScheduleError(`Job "${job.jobKey}" has an invalid cron schedule: ${validationError}`);
    const computed = nextCronTick(parseCron(job.schedule), new Date());
    if (!computed) throw new PluginJobScheduleError(`Job "${job.jobKey}" schedule "${job.schedule}" never produces a next run`);
    return computed;
  }

  function tick(signal?: AbortSignal): Promise<void> {
    if (!canRun()) return Promise.resolve();
    if (ticking) return ticking;
    tickCount++; lastTickAt = new Date();
    ticking = refresh(signal).finally(() => { ticking = undefined; });
    return ticking;
  }

  return {
    async start(coordinator) {
      if (worker) { await worker.ready; return; }
      running = true;
      worker = registerDeadlineWork(coordinator, DELIVERY_QUEUES.pluginSchedules, {
        run: tick, next: async () => next, canRun, retryMs: tickIntervalMs,
        notificationCoalesceMs: tickIntervalMs,
      });
      await worker.ready;
    },
    async stop() {
      running = false;
      for (const unsubscribe of subscriptions.values()) unsubscribe();
      subscriptions.clear();
      await Promise.allSettled([ticking]);
      while (inFlight.size) await Promise.allSettled([...inFlight]);
      const results = await track(Promise.allSettled([...pendingSettlements.keys()].map(settle)));
      const failures = results.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Plugin job completion persistence failed during shutdown");
    },
    async registerPlugin(pluginId) {
      unregistered.delete(pluginId);
      subscriptions.get(pluginId)?.();
      const handle = workerManager.getWorker(pluginId);
      if (handle) {
        const wake = () => worker?.wake();
        handle.on("status", wake);
        subscriptions.set(pluginId, () => handle.off("status", wake));
      }
      worker?.wake();
    },
    async unregisterPlugin(pluginId) {
      unregistered.add(pluginId);
      unregisterEpochs.set(pluginId, (unregisterEpochs.get(pluginId) ?? 0) + 1);
      nativeGitHubProjectBoard?.cancelPlugin(pluginId);
      subscriptions.get(pluginId)?.(); subscriptions.delete(pluginId);
      worker?.wake();
      const runs = await db.select().from(pluginJobRuns).where(and(
        eq(pluginJobRuns.pluginId, pluginId), inArray(pluginJobRuns.status, ["pending", "queued", "running"]),
      ));
      for (const run of runs) {
        if (activeJobs.has(run.jobId) || pendingSettlements.has(run.jobId)) continue;
        await db.transaction(async tx => {
          const [current] = await tx.select().from(pluginJobRuns).where(eq(pluginJobRuns.id, run.id)).for("update");
          // A completion may have committed after the discovery read. Never
          // overwrite its result, or the result still retained for persistence.
          if (!current || !["running", "queued", "pending"].includes(current.status)
            || activeJobs.has(current.jobId) || pendingSettlements.has(current.jobId)) return;
          await pluginJobStore(tx).completeRun(current.id, { status: "cancelled", error: "Plugin unregistered",
            durationMs: current.startedAt ? Date.now() - current.startedAt.getTime() : null });
        });
      }
    },
    triggerJob(jobId, trigger = "manual", retryRunIdOrOptions) {
      return track((async () => {
        if (dispatchGuard?.processRole === "web") {
          throw new Error("Plugin job scheduler is disabled on web_metadata_only process role");
        }
        if (!canRun()) throw new Error("Plugin job scheduler is not accepting work");
        const job = await jobStore.getJobById(jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        if (isNativeGitHubBoardJobKey(job.jobKey)) throw new Error("Native GitHub board jobs refuse manual and retry triggers");
        if (job.status !== "active") throw new Error(`Job "${job.jobKey}" is not active (status: ${job.status})`);
        if (activeJobs.has(jobId) || pendingSettlements.has(jobId)) throw new Error(`Job "${job.jobKey}" is already running`);
        const runs = await db.select({ id: pluginJobRuns.id }).from(pluginJobRuns).where(and(
          eq(pluginJobRuns.jobId, jobId), inArray(pluginJobRuns.status, ["pending", "queued", "running"]),
        )).limit(1);
        if (runs.length) throw new Error(`Job "${job.jobKey}" already has a running execution`);
        if (unregistered.has(job.pluginId) || !workerManager.isRunning(job.pluginId)) throw new Error(`Worker for plugin "${job.pluginId}" is not running`);
        const { retryRunId, companyId } = typeof retryRunIdOrOptions === "string"
          ? { retryRunId: retryRunIdOrOptions, companyId: undefined } : retryRunIdOrOptions ?? {};
        const retryCompanyId = retryRunId === undefined ? undefined : await retriedCompany(job, trigger, retryRunId);
        if (retryCompanyId !== undefined && companyId != null && companyId !== retryCompanyId) {
          throw new Error("Retry company differs from the company of the prior run");
        }
        const result = await dispatch(job, trigger, undefined, retryCompanyId ?? companyId ?? undefined);
        if (!result) throw new Error(`Job "${job.jobKey}" is no longer available`);
        return result;
      })());
    },
    tick,
    setDispatchGuard(guard) {
      dispatchGuard = guard;
    },
    async activateJob(jobId) {
      const job = await jobStore.getJobById(jobId);
      if (!job) throw new Error(`Job not found: ${jobId}`);
      // Validate even when a future run is kept: the schedule may have changed while paused.
      const computed = job.schedule ? nextRunOrThrow(job) : undefined;
      const hasFutureRun = Boolean(job.nextRunAt && job.nextRunAt.getTime() > Date.now());
      await jobStore.updateJobStatus(jobId, "active", computed && !hasFutureRun ? { nextRunAt: computed } : undefined);
      worker?.wake();
    },
    async repairActiveJob(jobId) {
      const job = await jobStore.getJobById(jobId);
      if (!job || job.status !== "active" || job.nextRunAt !== null || !job.schedule) return false;
      const armed = await jobStore.armStuckActiveJob(jobId, nextRunOrThrow(job));
      if (armed) worker?.wake();
      return armed;
    },
    diagnostics: () => ({ running, activeJobCount: activeJobs.size, activeJobIds: [...activeJobs], tickCount,
      lastTickAt: lastTickAt?.toISOString() ?? null }),
  };
}
