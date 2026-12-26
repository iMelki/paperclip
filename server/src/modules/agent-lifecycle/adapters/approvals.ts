import { agentAppearanceSchema, isPausedAgentSetup, pausedAgentSetupFields } from "@paperclipai/shared";
import { approvals, type Db } from "@paperclipai/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { unprocessable } from "../../../errors.js";
import { approvalResolutionRecords, resolvableApprovalStatuses } from "../../../lib/approval-records.js";
import {
  enforceHireApprovalPermissionBoundary,
  restoreHireApprovalPayloadFromPendingAgent,
} from "../../../services/hire-approval-payload.js";
import { agentRecords } from "./records.js";
import { createLifecycleStore } from "./postgres.js";
import type { LifecycleEffects } from "./effects.js";

export type HireDecisionTarget = string | { approvalId: string };
type HireDecisionResult = {
  approval: typeof approvals.$inferSelect | null;
  agent: Awaited<ReturnType<ReturnType<typeof agentRecords>["getById"]>>;
  applied: boolean;
  activated: boolean;
  hireApprovedAgentId: string | null;
};

export function hireApprovalService(db: Db, effects: LifecycleEffects) {
  const { getExistingApproval, resolveApproval } = approvalResolutionRecords(db);
  async function decide(target: HireDecisionTarget, status: "approved" | "rejected", userId: string, note?: string | null): Promise<HireDecisionResult | null> {
    const initial = typeof target === "string"
      ? await agentRecords(db, effects).getById(target)
      : await getExistingApproval(target.approvalId);
    if (!initial) return null;
    if (typeof target !== "string" && (!("type" in initial) || initial.type !== "hire_agent")) throw unprocessable("Expected a hire approval");
    const companyId = initial.companyId;
    // Hire decisions acquire the company lock before changing an approval or agent.
    return effects.transaction(db, companyId, async (tx, publications) => {
      const records = agentRecords(tx, effects);
      let approvalId = typeof target === "string" ? null : target.approvalId;
      if (typeof target === "string") {
        const [open] = await tx.select({ id: approvals.id }).from(approvals).where(and(
          eq(approvals.companyId, companyId), eq(approvals.type, "hire_agent"),
          inArray(approvals.status, resolvableApprovalStatuses),
          sql`${approvals.payload}->>'agentId' = ${target}`,
        )).orderBy(desc(approvals.createdAt)).limit(1);
        approvalId = open?.id ?? null;
      }
      let approval: typeof approvals.$inferSelect | null = null;
      let applied = true;
      if (approvalId) {
        const result = await resolveApproval(approvalId, status, userId, note, tx);
        approval = result.approval;
        applied = result.applied;
      }
      const payload = approval?.payload ?? {};
      let agentId = typeof target === "string" ? target : typeof payload.agentId === "string" ? payload.agentId : null;
      if (applied && status === "approved") {
        let activatedPausedSetup = false;
        if (agentId) {
          if (approval) {
            const pendingAgent = await records.getById(agentId);
            if (
              !pendingAgent
              || pendingAgent.companyId !== companyId
              || pendingAgent.status !== "pending_approval"
            ) {
              throw unprocessable("Hire approval requires a pending agent in the same company", {
                code: "hire_approval_pending_agent_mismatch",
                approvalId: approval.id,
                agentId,
              });
            }
            const restoredPayload = restoreHireApprovalPayloadFromPendingAgent(
              payload,
              pendingAgent as unknown as Record<string, unknown>,
            );
            const guardedPayload = enforceHireApprovalPermissionBoundary(
              restoredPayload,
              pendingAgent as unknown as Record<string, unknown>,
            );
            activatedPausedSetup = isPausedAgentSetup(pendingAgent.metadata) || isPausedAgentSetup(guardedPayload.metadata);
            const activationPayload = activatedPausedSetup
              ? { ...guardedPayload, budgetMonthlyCents: 0 }
              : guardedPayload;
            const activated = await records.activatePendingApproval(
              agentId,
              activationPayload,
              approval.requestedByUserId,
              companyId,
            );
            if (!activated?.activated) {
              throw unprocessable("Hire approval could not activate the pending agent", {
                code: "hire_approval_activation_not_applied",
                approvalId: approval.id,
                agentId,
              });
            }
          } else {
            const activated = await records.activatePendingApproval(agentId, null, userId, companyId);
            applied = activated?.activated ?? false;
          }
        } else {
          const guardedPayload = enforceHireApprovalPermissionBoundary(payload);
          const pausedSetup = isPausedAgentSetup(guardedPayload.metadata);
          activatedPausedSetup = pausedSetup;
          const created = await records.create(companyId, {
            name: String(guardedPayload.name ?? "New Agent"),
            appearance: guardedPayload.appearance == null ? undefined : agentAppearanceSchema.parse(guardedPayload.appearance),
            role: String(guardedPayload.role ?? "general"),
            title: typeof guardedPayload.title === "string" ? guardedPayload.title : null,
            icon: typeof guardedPayload.icon === "string" ? guardedPayload.icon : null,
            reportsTo: typeof guardedPayload.reportsTo === "string" ? guardedPayload.reportsTo : null,
            capabilities: typeof guardedPayload.capabilities === "string" ? guardedPayload.capabilities : null,
            adapterType: String(guardedPayload.adapterType ?? "process"),
            adapterConfig:
              typeof guardedPayload.adapterConfig === "object" && guardedPayload.adapterConfig !== null
                ? (guardedPayload.adapterConfig as Record<string, unknown>)
                : {},
            runtimeConfig:
              typeof guardedPayload.runtimeConfig === "object"
                && guardedPayload.runtimeConfig !== null
                && !Array.isArray(guardedPayload.runtimeConfig)
                ? (guardedPayload.runtimeConfig as Record<string, unknown>)
                : {},
            defaultEnvironmentId:
              typeof guardedPayload.defaultEnvironmentId === "string"
                ? guardedPayload.defaultEnvironmentId
                : null,
            budgetMonthlyCents:
              typeof guardedPayload.budgetMonthlyCents === "number" ? guardedPayload.budgetMonthlyCents : 0,
            metadata:
              typeof guardedPayload.metadata === "object" && guardedPayload.metadata !== null && !Array.isArray(guardedPayload.metadata)
                ? (guardedPayload.metadata as Record<string, unknown>)
                : null,
            status: pausedSetup ? "paused" : "idle",
            ...(pausedSetup ? { pausedAt: new Date(), pauseReason: "manual" as const } : {}),
            spentMonthlyCents: 0,
            permissions:
              typeof guardedPayload.permissions === "object"
                && guardedPayload.permissions !== null
                && !Array.isArray(guardedPayload.permissions)
                ? (guardedPayload.permissions as Record<string, unknown>)
                : undefined,
            lastHeartbeatAt: null,
            ...(pausedSetup ? pausedAgentSetupFields(guardedPayload.metadata) : {}),
          }, { runnerResolved: true, createdByUserId: approval!.requestedByAgentId ? null : approval!.requestedByUserId, responsibleUserId: approval!.requestedByUserId });
          if (!created?.id) {
            throw unprocessable("Hire approval did not produce an agent", {
              code: "hire_approval_agent_missing",
              approvalId: approval!.id,
            });
          }
          agentId = created.id;
        }
        const approvedAgent = agentId ? await records.getById(agentId) : null;
        const pausedSetup = activatedPausedSetup || isPausedAgentSetup(payload.metadata) || isPausedAgentSetup(approvedAgent?.metadata);
        if (approval && agentId && !pausedSetup && typeof payload.budgetMonthlyCents === "number" && payload.budgetMonthlyCents > 0) {
          await effects.setAgentBudget(tx, publications, companyId, agentId, payload.budgetMonthlyCents, userId);
        }
      } else if (applied && agentId) {
        if (approval) await records.rejectPendingHire(agentId, companyId);
        else {
          const before = await records.getById(agentId);
          if (before && before.companyId === companyId) {
            await createLifecycleStore(tx, effects).change(agentId, "reject");
            applied = before.lifecycleState !== "rejected";
          } else {
            applied = false;
          }
        }
      }
      const loadedAgent = agentId ? await records.getById(agentId) : null;
      const scopedAgent = loadedAgent && loadedAgent.companyId === companyId ? loadedAgent : null;
      return { approval, agent: scopedAgent, applied,
        activated: status === "approved" && applied,
        hireApprovedAgentId: status === "approved" && applied && scopedAgent ? agentId : null };
    });
  }
  return { decide };
}
