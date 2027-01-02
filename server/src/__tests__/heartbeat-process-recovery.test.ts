import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySecrets,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  issueComments,
  issueRecoveryActions,
  routineRuns,
  routines,
} from "@paperclipai/db";
import {
  EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
} from "./helpers/embedded-postgres.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const mockTelemetryClient = vi.hoisted(() => ({
  track: vi.fn(),
  hashPrivateRef: vi.fn((value: string) => value),
}));
const mockAdapterExecute = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Completed mock adapter execution.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => mockTelemetryClient,
}));

vi.mock("../adapters/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../adapters/index.js")>();
  return {
    ...actual,
    getServerAdapter: (type: string) => {
      const adapter = actual.getServerAdapter(type);
      return {
        ...adapter,
        execute: mockAdapterExecute,
      };
    },
  };
});

import { heartbeatService } from "../services/heartbeat.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function waitForRunToSettle(
  heartbeat: ReturnType<typeof heartbeatService>,
  runId: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && ["succeeded", "failed", "cancelled", "timed_out"].includes(run.status)) {
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return heartbeat.getRun(runId);
}

describeEmbeddedPostgres("heartbeat fork routine concurrency and discard recovery (#246)", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-hb-fork-246");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS);

  afterEach(async () => {
    mockAdapterExecute.mockReset();
    mockAdapterExecute.mockResolvedValue({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Completed mock adapter execution.",
      provider: "test",
      model: "test-model",
    });
    await db.execute(sql`truncate table companies cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedRunFixture(input?: {
    agentStatus?: "paused" | "idle" | "running";
    runStatus?: "running" | "queued" | "failed";
    includeIssue?: boolean;
    contextSnapshot?: Record<string, unknown>;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const issueId = randomUUID();
    const now = new Date("2026-03-19T00:00:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(authUsers).values({
      id: "responsible-user",
      name: "Responsible User",
      email: "responsible-user@paperclip.local",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "responsible-user",
      status: "active",
      membershipRole: "owner",
    }).onConflictDoNothing();

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: input?.agentStatus ?? "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: input?.includeIssue === false ? {} : { issueId },
      status: input?.runStatus === "queued" ? "queued" : "claimed",
      runId,
      claimedAt: input?.runStatus === "queued" ? null : now,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: input?.runStatus ?? "running",
      wakeupRequestId,
      contextSnapshot: input?.includeIssue === false
        ? input?.contextSnapshot ?? {}
        : { ...(input?.contextSnapshot ?? {}), issueId },
      startedAt: input?.runStatus === "queued" ? null : now,
      updatedAt: now,
    });

    if (input?.includeIssue !== false) {
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Routine execution fixture issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        checkoutRunId: runId,
        executionRunId: runId,
        responsibleUserId: "responsible-user",
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      });
    }

    return { companyId, agentId, runId, wakeupRequestId, issueId };
  }

  it("cancelling a run for a discarded issue does not start assignment recovery", async () => {
    const { agentId, runId, issueId } = await seedRunFixture({
      agentStatus: "idle",
      includeIssue: true,
    });
    const heartbeat = heartbeatService(db);

    const cancelled = await heartbeat.cancelRun(runId, "Cancelled because the routine execution issue was discarded", {
      discardIssueWork: true,
    });

    expect(cancelled?.status).toBe("cancelled");
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.executionRunId).toBeNull();
  });

  it("defers discarded-issue queues until both target runs are cancelled and resumes unrelated work explicitly", async () => {
    const { companyId, agentId, runId, issueId } = await seedRunFixture({ agentStatus: "idle", includeIssue: true });
    const queuedTargetRunId = randomUUID();
    const unrelatedRunId = randomUUID();
    const executedRunIds: string[] = [];
    mockAdapterExecute.mockClear();
    mockAdapterExecute.mockImplementation(async (rawInput?: unknown) => {
      executedRunIds.push((rawInput as { runId: string }).runId);
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Completed unrelated mock work.",
        provider: "test",
        model: "test-model",
      };
    });
    await db.insert(heartbeatRuns).values([
      { id: queuedTargetRunId, companyId, agentId, invocationSource: "assignment", status: "queued", contextSnapshot: { issueId } },
      { id: unrelatedRunId, companyId, agentId, invocationSource: "on_demand", status: "queued", contextSnapshot: {} },
    ]);
    const heartbeat = heartbeatService(db);
    try {
      await heartbeat.cancelRun(runId, "Discard target fixture", { discardIssueWork: true });
      expect((await heartbeat.getRun(queuedTargetRunId))?.status).toBe("queued");
      expect((await heartbeat.getRun(unrelatedRunId))?.status).toBe("queued");
      expect(mockAdapterExecute).not.toHaveBeenCalled();

      await heartbeat.cancelRun(queuedTargetRunId, "Discard target fixture", { discardIssueWork: true });
      expect((await heartbeat.getRun(runId))?.status).toBe("cancelled");
      expect((await heartbeat.getRun(queuedTargetRunId))?.status).toBe("cancelled");
      expect(mockAdapterExecute).not.toHaveBeenCalled();

      await db.transaction(async (tx) => {
        await tx.delete(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
      });
      expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId))).toEqual([]);

      await heartbeat.resumeQueuedRuns({ agentIds: [agentId] });
      await waitForRunToSettle(heartbeat, unrelatedRunId, 5_000);
      await heartbeat.drainActiveRunExecutions();
      expect(executedRunIds).toEqual([unrelatedRunId]);
      expect((await heartbeat.getRun(unrelatedRunId))?.status).toBe("succeeded");
    } finally {
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
      for (const id of [runId, queuedTargetRunId, unrelatedRunId]) {
        await heartbeat.cancelRun(id, "Discard fixture cleanup", { discardIssueWork: true });
      }
      await heartbeat.drainActiveRunExecutions();
    }
  });

  it("targets queue resume without starting other agents and keeps the default resume route", async () => {
    const first = await seedRunFixture({ agentStatus: "idle", runStatus: "queued", includeIssue: false });
    const second = await seedRunFixture({ agentStatus: "idle", runStatus: "queued", includeIssue: false });
    const heartbeat = heartbeatService(db);
    mockAdapterExecute.mockClear();
    try {
      await heartbeat.resumeQueuedRuns({ agentIds: [] });
      expect((await heartbeat.getRun(first.runId))?.status).toBe("queued");
      expect((await heartbeat.getRun(second.runId))?.status).toBe("queued");
      expect(mockAdapterExecute).not.toHaveBeenCalled();

      await heartbeat.resumeQueuedRuns({ agentIds: [first.agentId] });
      await waitForRunToSettle(heartbeat, first.runId, 5_000);
      await heartbeat.drainActiveRunExecutions();
      expect((await heartbeat.getRun(first.runId))?.status).toBe("succeeded");
      expect((await heartbeat.getRun(second.runId))?.status).toBe("queued");
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);

      await heartbeat.resumeQueuedRuns();
      await waitForRunToSettle(heartbeat, second.runId, 5_000);
      await heartbeat.drainActiveRunExecutions();
      expect((await heartbeat.getRun(second.runId))?.status).toBe("succeeded");
      expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
    } finally {
      for (const fixture of [first, second]) {
        await db.update(agents).set({ status: "paused" }).where(eq(agents.id, fixture.agentId));
        await heartbeat.cancelRun(fixture.runId, "Targeted resume fixture cleanup", { discardIssueWork: true });
      }
      await heartbeat.drainActiveRunExecutions();
    }
  });

  it("does not publish or start a queued run while another live run owns its issue despite spare agent capacity", async () => {
    const { companyId, agentId, runId, issueId } = await seedRunFixture({ agentStatus: "running", includeIssue: true });
    await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } } }).where(eq(agents.id, agentId));
    const competingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: competingRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "queued",
      contextSnapshot: { issueId },
    });
    const heartbeat = heartbeatService(db);
    mockAdapterExecute.mockClear();
    try {
      await heartbeat.resumeQueuedRuns({ agentIds: [agentId] });
      await heartbeat.drainActiveRunExecutions();
      expect((await heartbeat.getRun(competingRunId))?.status).toBe("queued");
      expect(mockAdapterExecute).not.toHaveBeenCalled();
    } finally {
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
      for (const id of [runId, competingRunId]) {
        await heartbeat.cancelRun(id, "Spare capacity fixture cleanup", { discardIssueWork: true });
      }
      await heartbeat.drainActiveRunExecutions();
    }
  });
});
