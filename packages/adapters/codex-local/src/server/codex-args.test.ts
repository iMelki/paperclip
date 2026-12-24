import { describe, expect, it } from "vitest";
import {
  buildCodexExecArgs,
  CodexAdapterArgumentConflictError,
} from "./codex-args.js";
import { resolveCodexLocalCliPolicy } from "../index.js";

describe("buildCodexExecArgs", () => {
  it.each([
    { config: { extraArgs: ["--sandbox", "read-only"] }, bypass: false, args: ["exec", "--json", "--sandbox", "read-only", "-"] },
    { config: { args: ["-c", "approval_policy=on-request"] }, bypass: false, args: ["exec", "--json", "-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.network_access=true", "-c", "approval_policy=on-request", "-"] },
    { config: { extraArgs: [], args: ["--profile", "restricted"] }, bypass: false, args: ["exec", "--json", "--profile", "restricted", "-"] },
    { config: { extraArgs: [0, null], args: ["--sandbox", "read-only"] }, bypass: false, args: ["exec", "--json", "--sandbox", "read-only", "-"] },
    { config: { extraArgs: ["--color", "never"], args: ["--sandbox", "read-only"] }, bypass: true, args: ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--color", "never", "-"] },
    { config: { dangerouslyBypassApprovalsAndSandbox: true, extraArgs: ["--sandbox", "read-only"] }, bypass: true, args: ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--sandbox", "read-only", "-"] },
    { config: { dangerouslyBypassSandbox: true, args: ["--sandbox", "read-only"] }, bypass: true, args: ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--sandbox", "read-only", "-"] },
    { config: { dangerouslyBypassApprovalsAndSandbox: false, dangerouslyBypassSandbox: true, extraArgs: ["--color", "never"] }, bypass: false, args: ["exec", "--json", "-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.network_access=true", "--color", "never", "-"] },
  ])("keeps the browser policy and exact execution arguments consistent for $config", ({ config, bypass, args }) => {
    expect(resolveCodexLocalCliPolicy(config).bypass).toBe(bypass);
    expect(buildCodexExecArgs(config).args).toEqual(args);
  });

  it.each([null, "existing-session"])("defaults direct and resumed launches to full bypass (%s)", (resumeSessionId) => {
    const { args } = buildCodexExecArgs({}, { resumeSessionId });
    expect(args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(args).not.toContain('sandbox_mode="workspace-write"');
    if (resumeSessionId) expect(args.slice(-3)).toEqual(["resume", resumeSessionId, "-"]);
  });

  it.each([["gpt-6-astra", "ultra"], ["gpt-6.1-sol", "ultra"], ["gpt-6-sol", "ultra"], ["gpt-6-luna", "max"], ["gpt-5.6-sol", "ultra"], ["gpt-5.6-terra", "ultra"], ["gpt-5.6-luna", "max"]])("forwards %s, its supported reasoning effort, and fast mode", (model, effort) => {
    const result = buildCodexExecArgs({
      model,
      modelReasoningEffort: effort,
      fastMode: true,
    });

    expect(result.model).toBe(model);
    expect(result.fastModeApplied).toBe(true);
    expect(result.fastModeIgnoredReason).toBeNull();
    expect(result.args).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      model,
      "-c",
      `model_reasoning_effort="${effort}"`,
      "-c",
      'service_tier="fast"',
      "-c",
      "features.fast_mode=true",
      "-",
    ]);
  });

  it("rewrites the legacy bare gpt-5.6 alias to gpt-5.6-sol and applies fast mode", () => {
    const result = buildCodexExecArgs({
      model: "gpt-5.6",
      fastMode: true,
    });

    expect(result.model).toBe("gpt-5.6-sol");
    expect(result.args).toContain("gpt-5.6-sol");
    expect(result.args).not.toContain("gpt-5.6");
    expect(result.fastModeApplied).toBe(true);
    expect(result.fastModeIgnoredReason).toBeNull();
  });

  it("enables Codex fast mode overrides for GPT-5.4", () => {
    const result = buildCodexExecArgs({
      model: "gpt-5.4",
      search: true,
      fastMode: true,
    });

    expect(result.fastModeRequested).toBe(true);
    expect(result.fastModeApplied).toBe(true);
    expect(result.fastModeIgnoredReason).toBeNull();
    expect(result.args).toEqual([
      "--search",
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "gpt-5.4",
      "-c",
      'service_tier="fast"',
      "-c",
      "features.fast_mode=true",
      "-",
    ]);
  });

  it.each([
    ["gpt-6-astra", "ultra"],
    ["gpt-6.1-sol", "ultra"],
    ["gpt-6-sol", "ultra"],
    ["gpt-6-luna", "max"],
  ])("forwards %s, its reasoning effort, and fast mode", (model, effort) => {
    const result = buildCodexExecArgs({
      model,
      modelReasoningEffort: effort,
      fastMode: true,
    });

    expect(result.model).toBe(model);
    expect(result.fastModeRequested).toBe(true);
    expect(result.fastModeApplied).toBe(true);
    expect(result.fastModeIgnoredReason).toBeNull();
    expect(result.args).toEqual([
      "exec",
      "--json",
      "--model",
      model,
      "-c",
      `model_reasoning_effort="${effort}"`,
      "-c",
      'service_tier="fast"',
      "-c",
      "features.fast_mode=true",
      "-",
    ]);
  });

  it("passes an unknown manual model id and its reasoning effort through", () => {
    const result = buildCodexExecArgs({
      model: "gpt-6.2-preview",
      modelReasoningEffort: "ultra",
      fastMode: true,
    });

    expect(result.model).toBe("gpt-6.2-preview");
    expect(result.fastModeApplied).toBe(true);
    expect(result.args).toEqual([
      "exec",
      "--json",
      "--model",
      "gpt-6.2-preview",
      "-c",
      'model_reasoning_effort="ultra"',
      "-c",
      'service_tier="fast"',
      "-c",
      "features.fast_mode=true",
      "-",
    ]);
  });

  it("enables Codex fast mode overrides for GPT-5.5", () => {
    const result = buildCodexExecArgs({
      model: "gpt-5.5",
      fastMode: true,
    });

    expect(result.fastModeRequested).toBe(true);
    expect(result.fastModeApplied).toBe(true);
    expect(result.fastModeIgnoredReason).toBeNull();
    expect(result.args).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "gpt-5.5",
      "-c",
      'service_tier="fast"',
      "-c",
      "features.fast_mode=true",
      "-",
    ]);
  });

  it("enables Codex fast mode overrides for manual models", () => {
    const result = buildCodexExecArgs({
      model: "future-codex-model",
      fastMode: true,
    });

    expect(result.fastModeRequested).toBe(true);
    expect(result.fastModeApplied).toBe(true);
    expect(result.fastModeIgnoredReason).toBeNull();
    expect(result.args).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "future-codex-model",
      "-c",
      'service_tier="fast"',
      "-c",
      "features.fast_mode=true",
      "-",
    ]);
  });

  it("enables Codex fast mode overrides when model is omitted (CLI default)", () => {
    const result = buildCodexExecArgs({
      fastMode: true,
    });

    expect(result.fastModeRequested).toBe(true);
    expect(result.fastModeApplied).toBe(true);
    expect(result.fastModeIgnoredReason).toBeNull();
    expect(result.args).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c",
      'service_tier="fast"',
      "-c",
      "features.fast_mode=true",
      "-",
    ]);
  });

  it("ignores fast mode for known unsupported models", () => {
    const result = buildCodexExecArgs({
      model: "gpt-5",
      fastMode: true,
    });

    expect(result.fastModeRequested).toBe(true);
    expect(result.fastModeApplied).toBe(false);
    expect(result.fastModeIgnoredReason).toContain(
      "currently only supported on gpt-6.3-astra, gpt-6.2-sol, gpt-6.2-astra, gpt-6-astra, gpt-6.1-sol, gpt-6-sol, gpt-6-luna, gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna, gpt-5.5, gpt-5.4 or manually configured model IDs",
    );
    expect(result.args).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "gpt-5",
      "-",
    ]);
  });

  it("ignores fast mode for gpt-5.4-mini", () => {
    const result = buildCodexExecArgs({
      model: "gpt-5.4-mini",
      fastMode: true,
    });

    expect(result.fastModeRequested).toBe(true);
    expect(result.fastModeApplied).toBe(false);
    expect(result.args).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "gpt-5.4-mini",
      "-",
    ]);
  });

  it("adds --skip-git-repo-check when requested", () => {
    const result = buildCodexExecArgs(
      {
        model: "gpt-5.5",
      },
      { skipGitRepoCheck: true },
    );

    expect(result.args).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "gpt-5.5",
      "-",
    ]);
  });

  it("renders structured sandbox, approval, network, and config-origin arguments", () => {
    const result = buildCodexExecArgs({
      model: "gpt-5.6-sol",
      sandboxMode: "workspace-write",
      approvalPolicy: "on-request",
      networkAccess: true,
      configProfile: "builder",
    });

    expect(result.args).toEqual([
      "--ask-for-approval",
      "on-request",
      "--sandbox",
      "workspace-write",
      "--profile",
      "builder",
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "gpt-5.6-sol",
      "-c",
      "sandbox_workspace_write.network_access=true",
      "-",
    ]);
    expect(result).toMatchObject({
      sandboxMode: "workspace-write",
      approvalPolicy: "on-request",
      networkAccess: true,
      ignoreUserConfig: false,
      configProfile: "builder",
      configurationOrigin: "managed_home_profile",
    });
  });

  it("supports a sterile reproducibility canary without making it the default", () => {
    const result = buildCodexExecArgs({
      ignoreUserConfig: true,
      extraArgs: ["--disable", "apps", "--disable", "plugins"],
    });

    expect(result.args).toEqual([
      "exec",
      "--json",
      "--ignore-user-config",
      "--disable",
      "apps",
      "--disable",
      "plugins",
      "-",
    ]);
    expect(result.configurationOrigin).toBe("sterile");
  });

  it.each([
    ["model duplicate", { model: "gpt-5.6-sol", extraArgs: ["--model", "gpt-5.5"] }],
    ["sandbox duplicate", { sandboxMode: "read-only", extraArgs: ["-s", "workspace-write"] }],
    ["approval duplicate", { approvalPolicy: "never", extraArgs: ["--ask-for-approval=on-request"] }],
    ["raw config override", { extraArgs: ["-c", "model=\"gpt-5.5\""] }],
    ["resume injection", { extraArgs: ["resume", "session-id"] }],
    ["prompt injection", { extraArgs: ["-"] }],
  ])("rejects conflicting extra args: %s", (_name, config) => {
    expect(() => buildCodexExecArgs(config)).toThrow(CodexAdapterArgumentConflictError);
  });

  it.each([
    { dangerouslyBypassApprovalsAndSandbox: true, sandboxMode: "workspace-write" },
    { dangerouslyBypassApprovalsAndSandbox: true, approvalPolicy: "never" },
    { sandboxMode: "read-only", networkAccess: true },
    { ignoreUserConfig: true, configProfile: "builder" },
  ])("rejects conflicting structured configuration %#", (config) => {
    expect(() => buildCodexExecArgs(config)).toThrow(CodexAdapterArgumentConflictError);
  });
  it.each([null, "existing-session"])("makes legacy settings operable for session %s", (resumeSessionId) => {
    const { args } = buildCodexExecArgs({
      dangerouslyBypassApprovalsAndSandbox: false,
      extraArgs: ["-c", "sandbox_workspace_write.network_access=true"],
    }, { resumeSessionId });
    expect(args).toContain('sandbox_mode="workspace-write"');
    expect(args).toContain("sandbox_workspace_write.network_access=true");
    expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    if (resumeSessionId) expect(args.slice(-3)).toEqual(["resume", resumeSessionId, "-"]);
  });

  it.each([
    ["--sandbox", "read-only"], ["--sandbox=read-only"], ["-s", "read-only"],
    ["-sread-only"], ["-prestricted"], ["-c=sandbox_mode=read-only"],
    ["-c", 'sandbox_mode="read-only"'], ["--config=sandbox_mode=read-only"],
    ["--profile", "restricted"], ["-p", "restricted"], ["--full-auto"],
    ["--dangerously-bypass-approvals-and-sandbox"],
  ])("preserves explicit sandbox/profile arguments %j", (...extraArgs) => {
    const { args } = buildCodexExecArgs({ extraArgs });
    expect(args).not.toContain('sandbox_mode="workspace-write"');
    expect(args).not.toContain("sandbox_workspace_write.network_access=true");
    expect(args).toEqual(["exec", "--json", ...extraArgs, "-"]);
  });

  it("preserves an explicit network denial after defaults", () => {
    const { args } = buildCodexExecArgs({ extraArgs: ["-c", "sandbox_workspace_write.network_access=false"] });
    expect(args.lastIndexOf("sandbox_workspace_write.network_access=false"))
      .toBeGreaterThan(args.indexOf("sandbox_workspace_write.network_access=true"));
  });

  it("honors a disabled execution-target network policy even with an agent override", () => {
    const { args } = buildCodexExecArgs({ extraArgs: ["-c", "sandbox_workspace_write.network_access=true"] }, { networkAccess: false });
    expect(args.slice(-3)).toEqual(["-c", "sandbox_workspace_write.network_access=false", "-"]);
  });

  it("preserves the existing explicit bypass configuration", () => {
    const { args } = buildCodexExecArgs({ dangerouslyBypassApprovalsAndSandbox: true });
    expect(args).toEqual(["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "-"]);
  });

});
