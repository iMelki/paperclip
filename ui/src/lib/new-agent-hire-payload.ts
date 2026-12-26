import type { CreateConfigValues } from "../components/AgentConfigForm";
import { buildNewAgentRuntimeConfig } from "./new-agent-runtime-config.js";
import type { AgentPermissions } from "@paperclipai/shared";

export function buildNewAgentHirePayload(input: {
  name: string;
  pausedSetup?: boolean;
  idempotencyKey?: string;
  effectiveRole: string;
  title?: string;
  reportsTo?: string | null;
  selectedSkillKeys?: string[];
  configValues: CreateConfigValues;
  adapterConfig: Record<string, unknown>;
  permissions?: Partial<AgentPermissions>;
}) {
  const {
    name,
    effectiveRole,
    title,
    reportsTo,
    selectedSkillKeys = [],
    configValues,
    adapterConfig,
    permissions,
    pausedSetup,
    idempotencyKey,
  } = input;

  if (pausedSetup) {
    return {
      name: name.trim(), role: effectiveRole, ...(title?.trim() ? { title: title.trim() } : {}),
      ...(reportsTo ? { reportsTo } : {}), ...(idempotencyKey ? { idempotencyKey } : {}),
      pausedSetup: true, adapterType: "process", adapterConfig: {} as Record<string, unknown>, defaultEnvironmentId: null,
      runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0, wakeOnDemand: false, wakeOnAssignment: false, wakeOnOnDemand: false, wakeOnAutomation: false, maxConcurrentRuns: 1 } },
      permissions: { canCreateAgents: false, canCreateSkills: false, canAssignTasks: false }, budgetMonthlyCents: 0,
      runner: undefined as CreateConfigValues["runner"] | undefined,
    };
  }
  return {
    ...(idempotencyKey ? { idempotencyKey } : {}),
    name: name.trim(),
    role: effectiveRole,
    ...(title?.trim() ? { title: title.trim() } : {}),
    ...(reportsTo ? { reportsTo } : {}),
    ...(selectedSkillKeys.length > 0 ? { desiredSkills: selectedSkillKeys } : {}),
    adapterType: configValues.adapterType,
    ...(configValues.runner ? { runner: configValues.runner } : {}),
    defaultEnvironmentId: configValues.defaultEnvironmentId ?? null,
    adapterConfig,
    runtimeConfig: buildNewAgentRuntimeConfig({
      heartbeatEnabled: configValues.heartbeatEnabled,
      intervalSec: configValues.intervalSec,
    }),
    budgetMonthlyCents: 0,
    ...(permissions ? { permissions } : {}),
    // The stored-session claim is not an agent column. The server derives the
    // owner from the actor and consumes the claim to bind the fixed OAuth token.
    // Send it only after a Claude subscription login reaches the `stored` state.
    ...(configValues.claudeStoredSessionId
      ? { storedSessionId: configValues.claudeStoredSessionId }
      : {}),
    // The apply-existing flag is not an agent column. The server binds the fixed
    // OAuth token reference to the owner stored value with no login round trip.
    // Send it only after the owner applies an existing stored login.
    ...(configValues.claudeApplyStoredLogin ? { applyStoredClaudeLogin: true } : {}),
  };
}

/** A 4xx means the server rejected this exact request, so the form unlocks and the next submit gets a new idempotency key. */
export function shouldUnlockHireSubmission(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  // 409 can mean the same idempotency key is still in flight
  // (server/src/services/agent-hire-idempotency.ts); keep the lock so a fresh key cannot duplicate the hire.
  return typeof status === "number" && status >= 400 && status < 500 && status !== 409;
}
