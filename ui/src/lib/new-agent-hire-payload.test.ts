// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildNewAgentHirePayload, shouldUnlockHireSubmission } from "./new-agent-hire-payload.js";
import { ApiError } from "../api/client.js";
import { codexLocalUIAdapter } from "../adapters/codex-local";
import { resolveCodexLocalCliPolicy } from "@paperclipai/adapter-codex-local";

describe("shouldUnlockHireSubmission", () => {
  it("unlocks on a 4xx rejection and keeps the lock on 409, 5xx or network errors", () => {
    expect(shouldUnlockHireSubmission(new ApiError("bad", 400, null))).toBe(true);
    expect(shouldUnlockHireSubmission(new ApiError("conflict", 409, null))).toBe(false);
    expect(shouldUnlockHireSubmission(new ApiError("unprocessable", 422, null))).toBe(true);
    expect(shouldUnlockHireSubmission(new ApiError("down", 503, null))).toBe(false);
    expect(shouldUnlockHireSubmission(new TypeError("Failed to fetch"))).toBe(false);
  });
});
import { defaultCreateValues } from "../components/agent-config-defaults.js";

describe("buildNewAgentHirePayload", () => {
  it.each([false, true])("preserves explicit automatic Legacy sandbox choice %s through the actual CLI policy", (bypass) => {
    const values = { ...defaultCreateValues, adapterType: "codex_local", runner: "auto" as const, dangerouslyBypassSandbox: bypass, codexLegacySandboxBypass: bypass };
    const payload = buildNewAgentHirePayload({ name: "Codex", effectiveRole: "general", configValues: values, adapterConfig: codexLocalUIAdapter.buildAdapterConfig(values) });
    expect(payload.runner).toBe("auto");
    expect(payload.adapterConfig.dangerouslyBypassApprovalsAndSandbox).toBe(bypass);
    expect(resolveCodexLocalCliPolicy(payload.adapterConfig).bypass).toBe(bypass);
    expect(payload.adapterConfig).not.toHaveProperty("codexLegacySandboxBypass");
  });
  it.each([undefined, "auto", "paperclip", "legacy"] as const)("keeps runner %s separate from Codex execution settings", (runner) => {
    const values = { ...defaultCreateValues, adapterType: "codex_local", runner, model: "gpt-5.6-sol", thinkingEffort: "high" };
    const payload = buildNewAgentHirePayload({ name: "Codex", effectiveRole: "general", configValues: values, adapterConfig: codexLocalUIAdapter.buildAdapterConfig(values) });
    expect(payload.adapterType).toBe("codex_local");
    expect(payload.runner).toBe(runner);
    expect(payload.adapterConfig).toMatchObject({ model: values.model, modelReasoningEffort: "high" });
    if (runner === "legacy") expect(payload.adapterConfig.dangerouslyBypassApprovalsAndSandbox).toBe(false);
    else expect(payload.adapterConfig).not.toHaveProperty("dangerouslyBypassApprovalsAndSandbox");
  });
  it("persists the selected default environment id", () => {
    expect(
      buildNewAgentHirePayload({
        name: "Linux Claude",
        effectiveRole: "general",
        configValues: {
          ...defaultCreateValues,
          adapterType: "claude_local",
          defaultEnvironmentId: "11111111-1111-4111-8111-111111111111",
        },
        adapterConfig: { foo: "bar" },
      }),
    ).toMatchObject({
      name: "Linux Claude",
      role: "general",
      adapterType: "claude_local",
      defaultEnvironmentId: "11111111-1111-4111-8111-111111111111",
      adapterConfig: { foo: "bar" },
      budgetMonthlyCents: 0,
    });
  });

  it("sends null when no default environment is selected", () => {
    expect(
      buildNewAgentHirePayload({
        name: "Local Claude",
        effectiveRole: "general",
        configValues: {
          ...defaultCreateValues,
          adapterType: "claude_local",
        },
        adapterConfig: {},
      }),
    ).toMatchObject({
      defaultEnvironmentId: null,
    });
  });

  it("sends the apply-existing flag when the owner applies a stored Claude login", () => {
    const payload = buildNewAgentHirePayload({
      name: "Stored Claude",
      effectiveRole: "general",
      configValues: {
        ...defaultCreateValues,
        adapterType: "claude_local",
        claudeApplyStoredLogin: true,
      },
      adapterConfig: {},
    });
    expect(payload).toMatchObject({ applyStoredClaudeLogin: true });
    // Apply-existing carries no stored-session claim.
    expect("storedSessionId" in payload).toBe(false);
  });

  it("omits the apply-existing flag when the owner does not apply a stored login", () => {
    const payload = buildNewAgentHirePayload({
      name: "Fresh Claude",
      effectiveRole: "general",
      configValues: { ...defaultCreateValues, adapterType: "claude_local" },
      adapterConfig: {},
    });
    expect("applyStoredClaudeLogin" in payload).toBe(false);
  });

  it("includes core trust preset permissions when provided", () => {
    expect(
      buildNewAgentHirePayload({
        name: "PR Reviewer",
        effectiveRole: "engineer",
        configValues: {
          ...defaultCreateValues,
          adapterType: "codex_local",
        },
        adapterConfig: {},
        permissions: {
          canCreateAgents: false,
          trustPreset: "low_trust_review",
          authorizationPolicy: {
            trustPreset: "low_trust_review",
            reviewPreset: {
              id: "low_trust_review",
              version: 1,
              rawOutputDisposition: "quarantine",
            },
            trustBoundary: {
              mode: "low_trust_review",
              companyId: "company-1",
              rootIssueId: "issue-root",
            },
          },
        },
      }),
    ).toMatchObject({
      permissions: {
        canCreateAgents: false,
        trustPreset: "low_trust_review",
        authorizationPolicy: {
          trustPreset: "low_trust_review",
          reviewPreset: {
            id: "low_trust_review",
            version: 1,
            rawOutputDisposition: "quarantine",
          },
          trustBoundary: {
            mode: "low_trust_review",
            companyId: "company-1",
            rootIssueId: "issue-root",
          },
        },
      },
    });
  });
});


describe("paused hire request", () => {
  it("emits an inert process request even if the editor previously held a configured provider", () => {
    const payload = buildNewAgentHirePayload({
      name: " CFO ", effectiveRole: "general", title: "Chief Financial Officer",
      reportsTo: "22222222-2222-4222-8222-222222222222", pausedSetup: true, idempotencyKey: "same-attempt",
      configValues: { ...defaultCreateValues, adapterType: "claude_local", heartbeatEnabled: true },
      adapterConfig: { command: "must-not-launch", env: { TOKEN: "SENTINEL_DO_NOT_TRANSMIT" } },
      selectedSkillKeys: ["must-not-install"], permissions: { canCreateAgents: true, canCreateSkills: true },
    });
    expect(payload).toMatchObject({ name: "CFO", pausedSetup: true, idempotencyKey: "same-attempt", adapterType: "process", adapterConfig: {}, defaultEnvironmentId: null, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false, wakeOnAssignment: false, wakeOnAutomation: false, intervalSec: 0 } }, permissions: { canCreateAgents: false, canCreateSkills: false, canAssignTasks: false } });
    expect(payload).not.toHaveProperty("desiredSkills");
    expect(JSON.stringify(payload)).not.toContain("SENTINEL");
    expect(JSON.stringify(payload)).not.toContain("must-not");
  });
});
