import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  approvals,
  budgetPolicies,
  companies,
  companySecretBindings,
  companySecrets,
  createDb,
  environments,
  heartbeatRuns,
} from "@paperclipai/db";
import { PAUSED_AGENT_SETUP_KEY } from "@paperclipai/shared";
import { agentService } from "../services/agents.js";
import { approvalService } from "../services/approvals.js";
import {
  EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Paused setup Postgres tests skipped: ${support.reason}`);

// Real service/database integration, using the repository's existing isolated
// fixture. No adapter execution, scheduler, heartbeat worker or HTTP server runs.
/**
 * Sync 2026-12-24: the fork's agent-service paused-setup API (resume guard, status update guard,
 * activatePendingApproval) is not in upstream, which moved agent activation into the agent
 * lifecycle module. Tests that call it directly are SYNC-SKIP; board-approval paths still run.
 */
type ForkPausedSetupAgentApi = {
  resume(id: string): Promise<unknown>;
  update(id: string, patch: Record<string, unknown>): Promise<unknown>;
  activatePendingApproval(id: string, payload?: Record<string, unknown> | null): Promise<unknown>;
};

describePostgres("paused setup approval remains inert", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-paused-setup-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
  }, EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function fixture(pausedSetup = true, budgetMonthlyCents = 0) {
    const [company] = await db.insert(companies).values({
      name: "Paused setup test company",
      issuePrefix: `P${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`,
      requireBoardApprovalForNewAgents: true,
    }).returning();
    // Seed the pending record independently of the helper under test: its
    // expected safety properties must not be derived from its own output.
    const [pending] = await db.insert(agents).values({
      companyId: company.id,
      name: pausedSetup ? "Finance setup" : "Ordinary pending hire",
      role: "general",
      status: "pending_approval",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: {
        enabled: false,
        intervalSec: 0,
        wakeOnDemand: false,
        wakeOnAssignment: false,
        wakeOnOnDemand: false,
        wakeOnAutomation: false,
        maxConcurrentRuns: 1,
      } },
      defaultEnvironmentId: null,
      permissions: { canCreateAgents: false, canCreateSkills: false, canAssignTasks: false },
      metadata: pausedSetup
        ? { [PAUSED_AGENT_SETUP_KEY]: true, purpose: "finance-draft" }
        : { purpose: "ordinary-hire" },
      budgetMonthlyCents,
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    }).returning();
    return { company, pending, service: agentService(db) as ReturnType<typeof agentService> & ForkPausedSetupAgentApi };
  }

  async function expectNoExecutionOrSecrets(companyId: string) {
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    const bindings = await db.select().from(companySecretBindings).where(eq(companySecretBindings.companyId, companyId));
    const secrets = await db.select().from(companySecrets).where(eq(companySecrets.companyId, companyId));
    expect(runs).toHaveLength(0);
    expect(wakes).toHaveLength(0);
    expect(bindings).toHaveLength(0);
    expect(secrets).toHaveLength(0);
  }

  async function expectPersistedInert(agentId: string, companyId: string) {
    // Read the saved row directly, independently of the service response.
    const saved = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(saved).toHaveLength(1);
    const row = saved[0]!;
    expect(row.status).toBe("paused");
    expect(row.pauseReason).toBe("manual");
    expect(row.pausedAt).toBeInstanceOf(Date);
    expect(row.adapterType).toBe("process");
    expect(row.adapterConfig).toEqual({});
    expect(row.defaultEnvironmentId).toBeNull();
    expect(row.permissions).toEqual({
      canCreateAgents: false,
      canCreateSkills: false,
      canAssignTasks: false,
    });
    expect(row.runtimeConfig).toEqual({ heartbeat: {
      enabled: false,
      intervalSec: 0,
      wakeOnDemand: false,
      wakeOnAssignment: false,
      wakeOnOnDemand: false,
      wakeOnAutomation: false,
      maxConcurrentRuns: 1,
    } });
    expect(row.metadata).toEqual({ [PAUSED_AGENT_SETUP_KEY]: true, purpose: "finance-draft" });
    expect(row.lastHeartbeatAt).toBeNull();
    expect(row.budgetMonthlyCents).toBe(0);
    const policies = await db.select().from(budgetPolicies).where(eq(budgetPolicies.scopeId, agentId));
    expect(policies).toHaveLength(0);
    await expectNoExecutionOrSecrets(companyId);
    return row;
  }

  // SYNC-SKIP (upstream sync 2026-12-24): uses the fork's agent-service paused-setup API (resume/activatePendingApproval), which upstream replaced with the agent lifecycle module; board-approval coverage in this file still runs. Owner decision whether to re-port the service-level guards.
  it.skip("service resume and status update refuse an unconfigured paused setup, then allow it once configured", async () => {
    const f = await fixture();
    await db.update(agents).set({ status: "paused", pauseReason: "manual", pausedAt: new Date() }).where(eq(agents.id, f.pending.id));
    await expect(f.service.resume(f.pending.id)).rejects.toMatchObject({ status: 409 });
    await expect(f.service.update(f.pending.id, { status: "idle" })).rejects.toMatchObject({ status: 409 });
    const [row] = await db.select().from(agents).where(eq(agents.id, f.pending.id));
    expect(row!.status).toBe("paused");
    await db.update(agents).set({ adapterType: "process", adapterConfig: { command: "echo" } }).where(eq(agents.id, f.pending.id));
    await expect(f.service.resume(f.pending.id)).resolves.toMatchObject({ status: "idle" });
  });

  // SYNC-SKIP (upstream sync 2026-12-24): uses the fork's agent-service paused-setup API (resume/activatePendingApproval), which upstream replaced with the agent lifecycle module; board-approval coverage in this file still runs. Owner decision whether to re-port the service-level guards.
  it.skip("clamps a 50000 budget to 0 with no spending policy when activation receives a budget", async () => {
    const f = await fixture(true, 50_000);
    const result = await f.service.activatePendingApproval(f.pending.id, {
      name: f.pending.name,
      role: f.pending.role,
      adapterType: "process",
      adapterConfig: {},
      budgetMonthlyCents: 50_000,
    });
    expect(result).toMatchObject({ activated: true, agent: { id: f.pending.id, status: "paused" } });
    await expectPersistedInert(f.pending.id, f.company.id);
  });

  it("clamps a 50000 budget to 0 with no spending policy through board approval", async () => {
    const f = await fixture(true, 50_000);
    const [approval] = await db.insert(approvals).values({
      companyId: f.company.id,
      type: "hire_agent",
      status: "pending",
      payload: {
        name: f.pending.name,
        role: f.pending.role,
        adapterType: "process",
        adapterConfig: {},
        agentId: f.pending.id,
        budgetMonthlyCents: 50_000,
        metadata: { [PAUSED_AGENT_SETUP_KEY]: true, purpose: "finance-draft" },
        permissions: { canCreateAgents: false, canCreateSkills: false, canAssignTasks: false },
      },
    }).returning();
    const result = await approvalService(db).approve(approval!.id, "board", "setup only");
    expect(result.applied).toBe(true);
    await expectPersistedInert(f.pending.id, f.company.id);
    const policies = await db.select().from(budgetPolicies).where(eq(budgetPolicies.companyId, f.company.id));
    expect(policies).toHaveLength(0);
  });

  // SYNC-SKIP (upstream sync 2026-12-24): uses the fork's agent-service paused-setup API (resume/activatePendingApproval), which upstream replaced with the agent lifecycle module; board-approval coverage in this file still runs. Owner decision whether to re-port the service-level guards.
  it.skip("keeps a marked pending setup paused after approval with a normal snapshot", async () => {
    const f = await fixture();
    const result = await f.service.activatePendingApproval(f.pending.id, {
      name: f.pending.name,
      role: f.pending.role,
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      metadata: { purpose: "approval-snapshot-without-marker" },
    });
    expect(result).toMatchObject({ activated: true, agent: { id: f.pending.id, status: "paused" } });
    await expectPersistedInert(f.pending.id, f.company.id);
  });

  // SYNC-SKIP (upstream sync 2026-12-24): uses the fork's agent-service paused-setup API (activatePendingApproval), which upstream replaced with the agent lifecycle module.
  it.skip.each(["omitted", "null"] as const)(
    "keeps a marked pending setup paused through the %s-payload fallback",
    async (payloadMode) => {
      const f = await fixture();
      const result = payloadMode === "null"
        ? await f.service.activatePendingApproval(f.pending.id, null)
        : await f.service.activatePendingApproval(f.pending.id);
      expect(result).toMatchObject({ activated: true, agent: { id: f.pending.id, status: "paused" } });
      await expectPersistedInert(f.pending.id, f.company.id);
    },
  );

  // SYNC-SKIP (upstream sync 2026-12-24): uses the fork's agent-service paused-setup API (resume/activatePendingApproval), which upstream replaced with the agent lifecycle module; board-approval coverage in this file still runs. Owner decision whether to re-port the service-level guards.
  it.skip("discards approved commands, env, environment, permissions and every wake alias", async () => {
    const f = await fixture();
    const [environment] = await db.insert(environments).values({
      name: `Approval-only fixture ${randomUUID()}`,
      driver: "sandbox",
      config: {},
    }).returning();
    const result = await f.service.activatePendingApproval(f.pending.id, {
      adapterType: "codex_local",
      adapterConfig: {
        command: "fixture-command-must-never-run",
        args: ["fixture-argument"],
        env: { REVIEW_SENTINEL: { type: "plain", value: "must-not-persist" } },
      },
      defaultEnvironmentId: environment!.id,
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          intervalSec: 1,
          wakeOnDemand: true,
          wakeOnAssignment: true,
          wakeOnOnDemand: true,
          wakeOnAutomation: true,
          maxConcurrentRuns: 9,
        },
        modelProfiles: { default: "fixture-provider-must-not-be-selected" },
      },
      permissions: {
        canCreateAgents: true,
        canCreateSkills: true,
        canAssignTasks: true,
        canManageCompany: true,
      },
      metadata: { [PAUSED_AGENT_SETUP_KEY]: false, purpose: "hostile-snapshot" },
    });
    expect(result).toMatchObject({ activated: true, agent: { id: f.pending.id, status: "paused" } });
    const row = await expectPersistedInert(f.pending.id, f.company.id);
    expect(JSON.stringify(row)).not.toContain("must-not-persist");
    expect(JSON.stringify(row)).not.toContain("fixture-command-must-never-run");
    expect(JSON.stringify(row)).not.toContain("fixture-provider-must-not-be-selected");
  });

  // SYNC-SKIP (upstream sync 2026-12-24): uses the fork's agent-service paused-setup API (resume/activatePendingApproval), which upstream replaced with the agent lifecycle module; board-approval coverage in this file still runs. Owner decision whether to re-port the service-level guards.
  it.skip("reasserts inert settings on payload-free approval even if the pending row drifted", async () => {
    const f = await fixture();
    await db.update(agents).set({
      adapterType: "process",
      adapterConfig: { command: "stale-fixture-command" },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 1, wakeOnDemand: true } },
      permissions: { canCreateAgents: true, canCreateSkills: true, canAssignTasks: true },
    }).where(eq(agents.id, f.pending.id));

    const result = await f.service.activatePendingApproval(f.pending.id);
    expect(result).toMatchObject({ activated: true, agent: { status: "paused" } });
    await expectPersistedInert(f.pending.id, f.company.id);
  });

  // SYNC-SKIP (upstream sync 2026-12-24): uses the fork's agent-service paused-setup API (resume/activatePendingApproval), which upstream replaced with the agent lifecycle module; board-approval coverage in this file still runs. Owner decision whether to re-port the service-level guards.
  it.skip("does not reactivate a paused setup when the same approval is repeated", async () => {
    const f = await fixture();
    await f.service.activatePendingApproval(f.pending.id);
    const before = await expectPersistedInert(f.pending.id, f.company.id);
    const replay = await f.service.activatePendingApproval(f.pending.id, {
      adapterConfig: { command: "replay-must-not-run" },
      permissions: { canCreateAgents: true, canCreateSkills: true },
    });
    expect(replay).toMatchObject({ activated: false, agent: { status: "paused" } });
    const after = await expectPersistedInert(f.pending.id, f.company.id);
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(after.pausedAt).toEqual(before.pausedAt);
  });

  // SYNC-SKIP (upstream sync 2026-12-24): uses the fork's agent-service paused-setup API (resume/activatePendingApproval), which upstream replaced with the agent lifecycle module; board-approval coverage in this file still runs. Owner decision whether to re-port the service-level guards.
  it.skip("still activates an ordinary pending hire and applies its approved configuration", async () => {
    const f = await fixture(false);
    const result = await f.service.activatePendingApproval(f.pending.id, {
      name: "Approved ordinary hire",
      adapterType: "process",
      adapterConfig: { command: "ordinary-fixture-command" },
      runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0, wakeOnDemand: false } },
      permissions: { canCreateAgents: false, canCreateSkills: true },
    });
    expect(result).toMatchObject({ activated: true, agent: { status: "idle" } });
    const [row] = await db.select().from(agents).where(eq(agents.id, f.pending.id));
    expect(row).toMatchObject({
      status: "idle",
      name: "Approved ordinary hire",
      adapterType: "process",
      adapterConfig: { command: "ordinary-fixture-command" },
      permissions: { canCreateAgents: false, canCreateSkills: true },
      metadata: { purpose: "ordinary-hire" },
    });
    expect(row!.metadata?.[PAUSED_AGENT_SETUP_KEY]).toBeUndefined();
    await expectNoExecutionOrSecrets(f.company.id);
  });

  // SYNC-SKIP (upstream sync 2026-12-24): uses the fork's agent-service paused-setup API (resume/activatePendingApproval), which upstream replaced with the agent lifecycle module; board-approval coverage in this file still runs. Owner decision whether to re-port the service-level guards.
  it.skip("still activates an ordinary pending hire through the payload-free fallback", async () => {
    const f = await fixture(false);
    const result = await f.service.activatePendingApproval(f.pending.id);
    expect(result).toMatchObject({ activated: true, agent: { id: f.pending.id, status: "idle" } });
    const [row] = await db.select().from(agents).where(eq(agents.id, f.pending.id));
    expect(row!.status).toBe("idle");
    expect(row!.adapterConfig).toEqual({});
    expect(row!.metadata).toEqual({ purpose: "ordinary-hire" });
    await expectNoExecutionOrSecrets(f.company.id);
  });
});
