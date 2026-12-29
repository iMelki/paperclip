import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, costEvents, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree, flattenRawPlan } from "./helpers/query-plan.js";
import { budgetService } from "../services/budgets.ts";
import { dashboardService, getUtcMonthStart } from "../services/dashboard.ts";
import { selectDashboardRunIds } from "../services/dashboard-run-selection.ts";

import { approvals, budgetIncidents, budgetPolicies, issues, projects } from "@paperclipai/db";
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres dashboard service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function utcDay(offsetDays: number): Date {
  const now = new Date();
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays, 12);
  return new Date(day);
}

function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

describe("getUtcMonthStart", () => {
  it("anchors the monthly spend window to UTC month boundaries", () => {
    expect(getUtcMonthStart(new Date("2026-03-31T20:30:00.000-05:00")).toISOString()).toBe(
      "2026-04-01T00:00:00.000Z",
    );
    expect(getUtcMonthStart(new Date("2026-04-01T00:30:00.000+14:00")).toISOString()).toBe(
      "2026-03-01T00:00:00.000Z",
    );
  });
});

describeEmbeddedPostgres("dashboard service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-dashboard-service-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(budgetIncidents);
    await db.delete(budgetPolicies);
    await db.delete(costEvents);
    await db.delete(approvals);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("selects distinct task cards before limiting and keeps taskless runs separate", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const repeatedIssueId = randomUUID();
    const otherIssueId = randomUUID();
    const activeRunId = randomUUID();
    const otherTaskRunId = randomUUID();
    const tasklessRunId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Dashboard cards", issuePrefix: "CARDS" },
      { id: otherCompanyId, name: "Other company", issuePrefix: "OTHER" },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: otherAgentId, companyId: otherCompanyId, name: "Other", role: "engineer", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
    await db.insert(heartbeatRuns).values([
      ...Array.from({ length: 6 }, (_, index) => ({
        id: randomUUID(), companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: repeatedIssueId },
        createdAt: new Date(`2026-04-10T10:0${index}:00.000Z`),
      })),
      { id: activeRunId, companyId, agentId, status: "running", contextSnapshot: { issueId: repeatedIssueId }, createdAt: new Date("2026-04-10T08:00:00.000Z") },
      { id: otherTaskRunId, companyId, agentId, status: "succeeded", contextSnapshot: { issueId: otherIssueId }, createdAt: new Date("2026-04-10T09:04:00.000Z") },
      { id: tasklessRunId, companyId, agentId, status: "succeeded", createdAt: new Date("2026-04-10T09:03:00.000Z") },
      { id: randomUUID(), companyId: otherCompanyId, agentId: otherAgentId, status: "running", contextSnapshot: { issueId: otherIssueId }, createdAt: new Date("2026-04-10T11:00:00.000Z") },
    ]);

    expect(await selectDashboardRunIds(db, companyId, 3)).toEqual([
      activeRunId, otherTaskRunId, tasklessRunId,
    ]);
  });

  it("collapses task cards on native issue id before context issue or task id", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const nativeIssueId = randomUUID();
    const staleContextIssueId = randomUUID();
    const taskId = randomUUID();
    const otherIssueId = randomUUID();
    const activeNativeRunId = randomUUID();
    const newerNativeRunId = randomUUID();
    const newerTaskRunId = randomUUID();
    const olderTaskRunId = randomUUID();
    const otherIssueRunId = randomUUID();

    await db.insert(companies).values({ id: companyId, name: "Native cards", issuePrefix: "NAT" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: activeNativeRunId, companyId, agentId, status: "running", nativeIssueId,
        contextSnapshot: { taskId: randomUUID() },
        createdAt: new Date("2026-04-10T08:00:00.000Z"),
      },
      {
        // Sorts ahead of the distinct issue. Without nativeIssueId this occupies a slot.
        id: newerNativeRunId, companyId, agentId, status: "succeeded", nativeIssueId,
        contextSnapshot: { issueId: staleContextIssueId },
        createdAt: new Date("2026-04-10T09:40:00.000Z"),
      },
      {
        // Sorts ahead of the older run for the same task. Without taskId both are kept.
        id: newerTaskRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { taskId },
        createdAt: new Date("2026-04-10T09:35:00.000Z"),
      },
      {
        id: olderTaskRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { taskId },
        createdAt: new Date("2026-04-10T09:20:00.000Z"),
      },
      {
        id: otherIssueRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: otherIssueId },
        createdAt: new Date("2026-04-10T09:10:00.000Z"),
      },
    ]);

    expect(await selectDashboardRunIds(db, companyId, 3)).toEqual([
      activeNativeRunId, newerTaskRunId, otherIssueRunId,
    ]);
  });

  it("collapses task cards on the bound issue id before context ids", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const boundIssueId = randomUUID();
    const otherIssueId = randomUUID();
    const boundRunId = randomUUID();
    const contextRunId = randomUUID();
    const otherIssueRunId = randomUUID();

    await db.insert(companies).values({ id: companyId, name: "Bound cards", issuePrefix: "BND" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(issues).values({ id: boundIssueId, companyId, title: "Bound task" });
    await db.insert(heartbeatRuns).values([
      {
        // Bound to the issue, with a stale context id. Without issueId this occupies two slots.
        id: boundRunId, companyId, agentId, status: "succeeded", scopeKind: "issue", issueId: boundIssueId,
        contextSnapshot: { issueId: randomUUID() },
        createdAt: new Date("2026-04-10T09:40:00.000Z"),
      },
      {
        id: contextRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: boundIssueId },
        createdAt: new Date("2026-04-10T09:30:00.000Z"),
      },
      {
        id: otherIssueRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: otherIssueId },
        createdAt: new Date("2026-04-10T09:10:00.000Z"),
      },
    ]);

    expect(await selectDashboardRunIds(db, companyId, 2)).toEqual([boundRunId, otherIssueRunId]);
  });

  it("short-circuits recent history in 1 CTE query when active runs satisfy limit and falls back cleanly on dense repeats under force_generic_plan", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const repeatedIssueId = randomUUID();
    const olderIssueOne = randomUUID();
    const olderIssueTwo = randomUUID();
    const activeIds = [randomUUID(), randomUUID(), randomUUID()];

    await db.insert(companies).values({ id: companyId, name: "Fast dashboard selection", issuePrefix: "FDS" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });

    const t0 = new Date("2026-04-10T06:00:00.000Z").getTime();
    let newestRepeatedId = "";
    const olderOneRunId = randomUUID();
    const olderTwoRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: olderTwoRunId,
        companyId,
        agentId,
        status: "succeeded",
        nativeIssueId: olderIssueTwo,
        createdAt: new Date(t0),
      },
      {
        id: olderOneRunId,
        companyId,
        agentId,
        status: "succeeded",
        nativeIssueId: olderIssueOne,
        createdAt: new Date(t0 + 1_000),
      },
      ...Array.from({ length: 130 }, (_, idx) => {
        const id = randomUUID();
        if (idx === 129) newestRepeatedId = id;
        return {
          id,
          companyId,
          agentId,
          status: "succeeded",
          nativeIssueId: repeatedIssueId,
          contextSnapshot: { issueId: repeatedIssueId, largeField: "x".repeat(512) },
          createdAt: new Date(t0 + 2_000 + idx * 1_000),
        };
      }),
      ...activeIds.map((id, idx) => ({
        id,
        companyId,
        agentId,
        status: idx === 0 ? "running" : "queued",
        nativeIssueId: randomUUID(),
        createdAt: new Date(t0 + 200_000 + idx * 1_000),
      })),
    ]);
    await db.execute(sql`analyze heartbeat_runs;`);

    const activeSatisfied = await captureClientQueries(db, () => selectDashboardRunIds(db, companyId, 3));
    expect(activeSatisfied.result).toEqual([activeIds[2], activeIds[1], activeIds[0]]);
    expect(activeSatisfied.queries).toHaveLength(1);
    expect(activeSatisfied.queries[0]!.query).toContain("'queued', 'running'");

    const genericNodes = await explainGenericPlan(db, activeSatisfied.queries[0]!);
    // The recent-history branch short-circuits (0 loops) when active runs already reach `limit`.
    expect(genericNodes.some((node) => node.loops === 0)).toBe(true);

    // When limit=6 exceeds the 3 active tasks and the initial adaptive window (100) only sees 1 repeated task,
    // fallback widens to MAX_CANDIDATES_PER_POOL (1000) to find the older distinct tasks.
    const fallbackResult = await selectDashboardRunIds(db, companyId, 6);
    expect(fallbackResult).toEqual([
      activeIds[2],
      activeIds[1],
      activeIds[0],
      newestRepeatedId,
      olderOneRunId,
      olderTwoRunId,
    ]);
  });

  it("aggregates the full 14-day run activity window without recent-run truncation", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const today = utcDay(0);
    const weekAgo = utcDay(-7);

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Other",
        issuePrefix: `T${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);

    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "running",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId: otherCompanyId,
        name: "OtherAgent",
        role: "engineer",
        status: "running",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    await db.insert(heartbeatRuns).values([
      ...Array.from({ length: 105 }, () => ({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        createdAt: today,
      })),
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        createdAt: weekAgo,
      },
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "timed_out",
        createdAt: weekAgo,
      },
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "cancelled",
        createdAt: weekAgo,
      },
      {
        id: randomUUID(),
        companyId: otherCompanyId,
        agentId: otherAgentId,
        invocationSource: "assignment",
        status: "succeeded",
        createdAt: weekAgo,
      },
    ]);

    const summary = await dashboardService(db).summary(companyId);

    expect(summary.runActivity).toHaveLength(14);
    const todayBucket = summary.runActivity.find((bucket) => bucket.date === utcDateKey(today));
    const weekAgoBucket = summary.runActivity.find((bucket) => bucket.date === utcDateKey(weekAgo));

    expect(todayBucket).toMatchObject({
      succeeded: 105,
      failed: 0,
      recovered: 0,
      other: 0,
      total: 105,
      failedByErrorCode: {},
    });
    expect(weekAgoBucket).toMatchObject({
      succeeded: 0,
      failed: 2,
      recovered: 0,
      other: 1,
      total: 3,
      // failed + timed_out with no error code both bucket under "unknown"
      failedByErrorCode: { unknown: 2 },
    });
  });

  it("separates recovered restart kills from true failures and breaks failures down by error code", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const day = utcDay(-2);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const base = {
      companyId,
      agentId,
      invocationSource: "assignment",
      createdAt: day,
    };

    // Direct recovery: a process-loss kill whose retry succeeded.
    const original = randomUUID();
    const retry = randomUUID();
    // Chained recovery: kill -> failed retry -> succeeded retry (both kills recovered).
    const chainedOriginal = randomUUID();
    const chainedRetry = randomUUID();
    const chainedRetrySuccess = randomUUID();
    // A genuine, unrecovered failure that should remain in the failed count.
    const trueFailure = randomUUID();

    await db.insert(heartbeatRuns).values([
      { ...base, id: original, status: "failed", errorCode: "process_lost" },
      { ...base, id: retry, status: "succeeded", retryOfRunId: original },
      { ...base, id: chainedOriginal, status: "failed", errorCode: "process_lost" },
      { ...base, id: chainedRetry, status: "failed", errorCode: "process_lost", retryOfRunId: chainedOriginal },
      { ...base, id: chainedRetrySuccess, status: "succeeded", retryOfRunId: chainedRetry },
      { ...base, id: trueFailure, status: "failed", errorCode: "provider_quota" },
    ]);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let summary!: Awaited<ReturnType<ReturnType<typeof dashboardService>["summary"]>>;
    try {
      const captured = await captureClientQueries(planDb, () => dashboardService(planDb).summary(companyId));
      summary = captured.result;

      const companyQuery = captured.queries.find((entry) => entry.query.includes('from "companies"'));
      expect(companyQuery?.query).toContain('"budget_monthly_cents"');
      expect(companyQuery?.query).not.toContain('"issue_prefix"');

      const runActivityQuery = captured.queries.find((entry) => entry.query.includes("recovered_runs"));
      expect(runActivityQuery).toBeDefined();

      const planTree = await explainGenericPlanTree(planDb, runActivityQuery!);
      const recursiveUnion = flattenRawPlan(planTree).find((node) => node["Node Type"] === "Recursive Union");
      expect(recursiveUnion).toBeDefined();

      const scannedCtes = flattenRawPlan(recursiveUnion!)
        .filter((node) => node["Node Type"] === "CTE Scan")
        .map((node) => String(node["CTE Name"] ?? ""));
      expect(scannedCtes).toContain("retry_edges");
      expect(scannedCtes).not.toContain("window_runs");
    } finally {
      await planDb.$client.end();
    }
    const bucket = summary.runActivity.find((b) => b.date === utcDateKey(day));

    expect(bucket).toMatchObject({
      succeeded: 2,
      // original + chainedOriginal + chainedRetry all recovered via a later success
      recovered: 3,
      failed: 1,
      other: 0,
      total: 6,
      failedByErrorCode: { provider_quota: 1 },
    });
    // process_lost kills that recovered must not leak into the failed breakdown.
    expect(bucket?.failedByErrorCode.process_lost).toBeUndefined();
  });

  it("estimates subscription token usage at API prices without counting it as billed spend", async () => {
    const companyId = randomUUID();
    const claudeAgentId = randomUUID();
    const codexAgentId = randomUUID();
    // Not later than now: the month total leaves out costs from the future.
    const today = new Date(Math.min(utcDay(0).getTime(), Date.now()));

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      budgetMonthlyCents: 10_000,
    });
    await db.insert(agents).values(
      [
        { id: claudeAgentId, name: "ClaudeCoder", adapterType: "claude_local" },
        { id: codexAgentId, name: "CodexCoder", adapterType: "codex_local" },
      ].map((agent) => ({
        ...agent,
        companyId,
        role: "engineer",
        status: "idle",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })),
    );

    const event = {
      companyId,
      provider: "anthropic",
      biller: "anthropic",
      occurredAt: today,
    };
    await db.insert(costEvents).values([
      // Subscription run: tokens recorded, booked at 0 cents.
      {
        ...event,
        agentId: claudeAgentId,
        billingType: "subscription_included",
        model: "claude-sonnet-4-6",
        inputTokens: 1_000_000,
        cachedInputTokens: 10_000_000,
        outputTokens: 100_000,
        costCents: 0,
      },
      // Metered run: real billed cents, must not be estimated again.
      {
        ...event,
        agentId: codexAgentId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 500_000,
        cachedInputTokens: 0,
        outputTokens: 50_000,
        costCents: 250,
      },
      // Subscription run on a model with no known rate.
      {
        ...event,
        agentId: codexAgentId,
        provider: "openai",
        biller: "chatgpt",
        billingType: "subscription_included",
        model: "gpt-9-experimental",
        inputTokens: 40,
        cachedInputTokens: 0,
        outputTokens: 2,
        costCents: 0,
      },
    ]);

    const summary = await dashboardService(db).summary(companyId);

    // Sonnet 4.6: 1M * $3 + 10M * $0.30 + 0.1M * $15 = $7.50
    expect(summary.costs.monthSpendCents).toBe(250);
    expect(summary.costs.monthUtilizationPercent).toBe(2.5);
    expect(summary.costs.monthEstimatedCents).toBeCloseTo(750, 6);
    expect(summary.costs.monthEstimatedTokens).toBe(11_100_000);
    expect(summary.costs.monthUnpricedTokens).toBe(42);
    expect(summary.costs.monthInputTokens).toBe(1_500_040);
    // The Codex rows report 0 cached tokens, so normalization leaves them as is.
    expect(summary.costs.monthCachedInputTokens).toBe(10_000_000);
    expect(summary.costs.monthOutputTokens).toBe(150_002);

    const todayBucket = summary.costs.spendDays.find((day) => day.date === utcDateKey(today));
    expect(todayBucket).toMatchObject({ billedCents: 250, estimatedCents: 750 });
    expect(summary.costs.spendDays).toHaveLength(14);

    expect(summary.costs.byAgent.map((row) => [row.label, row.billedCents, row.estimatedCents])).toEqual([
      ["ClaudeCoder", 0, 750],
      ["CodexCoder", 250, 0],
    ]);
    expect(summary.costs.byModel[0]).toMatchObject({ key: "claude-sonnet-4-6", estimatedCents: 750 });
  });

  it("normalizes Codex inclusive input, keeps sub-cent estimates and only estimates subscription rows", async () => {
    const companyId = randomUUID();
    const claudeAgentId = randomUUID();
    const codexAgentId = randomUUID();
    // Not later than now: the month total leaves out costs from the future.
    const today = new Date(Math.min(utcDay(0).getTime(), Date.now()));

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values(
      [
        { id: claudeAgentId, name: "ClaudeCoder", adapterType: "claude_local" },
        { id: codexAgentId, name: "CodexCoder", adapterType: "codex_local" },
      ].map((agent) => ({
        ...agent,
        companyId,
        role: "engineer",
        status: "idle",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })),
    );

    const claude = { companyId, agentId: claudeAgentId, provider: "anthropic", biller: "anthropic", occurredAt: today, costCents: 0 };
    const zero = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    await db.insert(costEvents).values([
      // Codex subscription: input_tokens INCLUDES the 900k cached reads.
      {
        ...claude,
        agentId: codexAgentId,
        provider: "openai",
        biller: "chatgpt",
        billingType: "subscription_included",
        costStatus: "unpriced",
        model: "gpt-5",
        ...zero,
        inputTokens: 1_000_000,
        cachedInputTokens: 900_000,
      },
      // Claude subscription: input is exclusive of cache. 1k Haiku 4.5 input = 0.1 cent.
      { ...claude, billingType: "subscription_included", model: "claude-haiku-4-5", ...zero, inputTokens: 1_000 },
      // Subscription on an unlisted variant: unpriced, not guessed from claude-opus-4.
      { ...claude, billingType: "subscription_included", model: "claude-opus-4-99", ...zero, inputTokens: 10 },
      // Fixed-fee and unknown-billing rows reported at $0: no estimate, not unpriced.
      { ...claude, billingType: "fixed", model: "claude-sonnet-4-6", ...zero, inputTokens: 5_000 },
      { ...claude, billingType: "unknown", model: "claude-sonnet-4-6", ...zero, inputTokens: 50 },
      // Credits and metered rows the ledger marks unpriced: visible as unpriced usage.
      { ...claude, billingType: "credits", costStatus: "unpriced", model: "claude-sonnet-4-6", ...zero, inputTokens: 300 },
      { ...claude, billingType: "metered_api", costStatus: "unpriced", model: "claude-opus-4-8", ...zero, outputTokens: 200 },
    ]);

    const { costs } = await dashboardService(db).summary(companyId);

    // gpt-5: 100k fresh * $1.25 + 900k cached * $0.125 = $0.2375; Haiku adds 0.1 cent.
    expect(costs.monthSpendCents).toBe(0);
    expect(costs.monthEstimatedCents).toBeCloseTo(23.85, 6);
    expect(costs.monthEstimatedTokens).toBe(1_001_000);
    expect(costs.monthUnpricedTokens).toBe(510);
    expect(costs.monthInputTokens).toBe(100_000 + 1_000 + 10 + 5_000 + 50 + 300);
    expect(costs.monthCachedInputTokens).toBe(900_000);
    expect(costs.monthOutputTokens).toBe(200);

    const todayBucket = costs.spendDays.find((day) => day.date === utcDateKey(today));
    expect(todayBucket?.estimatedCents).toBeCloseTo(23.85, 6);
    expect(todayBucket?.unpricedTokens).toBe(510);

    const haiku = costs.byModel.find((row) => row.key === "claude-haiku-4-5");
    expect(haiku?.estimatedCents).toBeCloseTo(0.1, 6);
    expect(costs.byModel.find((row) => row.key === "claude-opus-4-99")).toMatchObject({
      estimatedCents: 0,
      unpricedTokens: 10,
    });
    expect(costs.byAgent.find((row) => row.label === "CodexCoder")).toMatchObject({ tokens: 1_000_000, unpricedTokens: 0 });
  });
});
