import {
  adapterDefaultTimeoutSec,
  resolveAdapterTimeoutSec,
  resolvePaperclipRunnerTimeoutMs,
  resolveHttpAdapterTimeout,
} from "@paperclipai/adapter-utils/adapter-timeout";

export type HeartbeatRunOutcome = "succeeded" | "interrupted" | "failed" | "cancelled" | "timed_out";

export type HeartbeatRunStopReason =
  | "completed"
  | "interrupted"
  | "timeout"
  | "cancelled"
  | "budget_paused"
  | "paused"
  | "max_turns_exhausted"
  | "process_lost"
  | "unmanaged_background_task_stopped"
  | "adapter_failed";

export interface HeartbeatRunTimeoutPolicy {
  effectiveTimeoutSec: number | null;
  effectiveTimeoutMs?: number | null;
  timeoutConfigured: boolean;
  timeoutSource: "config" | "env" | "default" | "unknown" | "configured" | "sandbox_default" | "unlimited";
}

export interface HeartbeatRunStopMetadata extends HeartbeatRunTimeoutPolicy {
  stopReason: HeartbeatRunStopReason;
  timeoutFired: boolean;
}

function heartbeatTimeoutSource(
  source: "configured" | "env" | "adapter_default",
): HeartbeatRunTimeoutPolicy["timeoutSource"] {
  if (source === "configured") return "config";
  if (source === "env") return "env";
  return "default";
}

export function normalizeMaxTurnStopReason(value: unknown): Extract<HeartbeatRunStopReason, "max_turns_exhausted"> | null {
  return value === "max_turns_exhausted" || value === "turn_limit_exhausted"
    ? "max_turns_exhausted"
    : null;
}

export function resolveHeartbeatRunTimeoutPolicy(
  adapterType: string,
  adapterConfig: Record<string, unknown> | null | undefined,
): HeartbeatRunTimeoutPolicy {
  const config = adapterConfig ?? {};

  if (adapterType === "http") {
    const resolved = resolveHttpAdapterTimeout({
      timeoutSec: config.timeoutSec,
      timeoutMs: config.timeoutMs,
    });
    return {
      effectiveTimeoutSec: resolved.timeoutMs / 1000,
      effectiveTimeoutMs: resolved.timeoutMs,
      timeoutConfigured: resolved.source === "configured",
      timeoutSource: heartbeatTimeoutSource(resolved.source),
    };
  }

  const resolved = resolveAdapterTimeoutSec({
    configured: config.timeoutSec,
    adapterDefaultSec: adapterDefaultTimeoutSec(adapterType),
  });

  if (adapterType === "paperclip_runner") {
    // The runner coordinator accepts only 1s to 24h, so report the timeout it
    // actually enforces rather than the raw configured or env value.
    const timeoutMs = resolvePaperclipRunnerTimeoutMs({ configured: config.timeoutSec });
    return {
      effectiveTimeoutSec: timeoutMs / 1000,
      timeoutConfigured: resolved.source === "configured",
      timeoutSource: heartbeatTimeoutSource(resolved.source),
    };
  }

  return {
    effectiveTimeoutSec: resolved.timeoutSec,
    timeoutConfigured: resolved.source === "configured",
    timeoutSource: heartbeatTimeoutSource(resolved.source),
  };
}

export function inferHeartbeatRunStopReason(input: {
  outcome: HeartbeatRunOutcome;
  errorCode?: string | null;
  errorMessage?: string | null;
}): HeartbeatRunStopReason {
  if (input.outcome === "succeeded") return "completed";
  if (input.outcome === "interrupted") return "interrupted";
  const maxTurnStopReason = normalizeMaxTurnStopReason(input.errorCode);
  if (maxTurnStopReason) return maxTurnStopReason;
  if (input.outcome === "timed_out") return "timeout";
  if (input.outcome === "failed" && input.errorCode === "unmanaged_background_task_stopped") return "unmanaged_background_task_stopped";
  if (input.outcome === "failed" && input.errorCode === "process_lost") return "process_lost";
  if (input.outcome === "cancelled") {
    const message = (input.errorMessage ?? "").toLowerCase();
    if (message.includes("budget")) return "budget_paused";
    if (message.includes("pause") || message.includes("paused")) return "paused";
    return "cancelled";
  }
  return "adapter_failed";
}

export function buildHeartbeatRunStopMetadata(input: {
  adapterType: string;
  adapterConfig: Record<string, unknown> | null | undefined;
  outcome: HeartbeatRunOutcome;
  errorCode?: string | null;
  errorMessage?: string | null;
}): HeartbeatRunStopMetadata {
  const timeoutPolicy = resolveHeartbeatRunTimeoutPolicy(input.adapterType, input.adapterConfig);
  const stopReason = inferHeartbeatRunStopReason(input);
  return {
    ...timeoutPolicy,
    stopReason,
    timeoutFired: stopReason === "timeout",
  };
}

export function mergeHeartbeatRunStopMetadata(
  resultJson: Record<string, unknown> | null | undefined,
  metadata: HeartbeatRunStopMetadata,
): Record<string, unknown> {
  const existingMaxTurnStopReason = normalizeMaxTurnStopReason(resultJson?.stopReason);
  // Only a complete, valid adapter resolution overrides the config fallback.
  // Older adapters and persisted rows retain their existing interpretation.
  const resolution = resultJson?.adapterExecutionTimeout;
  let timeoutPolicy: HeartbeatRunTimeoutPolicy = metadata;
  if (metadata.effectiveTimeoutMs == null && resolution && typeof resolution === "object" && !Array.isArray(resolution)) {
    const { timeoutSec, source } = resolution as Record<string, unknown>;
    if (typeof timeoutSec === "number" && Number.isFinite(timeoutSec) && timeoutSec >= 0 &&
        (source === "configured" || (source === "sandbox_default" && timeoutSec > 0) ||
         (source === "unlimited" && timeoutSec === 0))) {
      timeoutPolicy = {
        effectiveTimeoutSec: timeoutSec,
        timeoutConfigured: source === "configured",
        timeoutSource: source,
      };
    }
  }
  return {
    ...(resultJson ?? {}),
    stopReason: existingMaxTurnStopReason ?? metadata.stopReason,
    effectiveTimeoutSec: timeoutPolicy.effectiveTimeoutSec,
    timeoutConfigured: timeoutPolicy.timeoutConfigured,
    timeoutSource: timeoutPolicy.timeoutSource,
    timeoutFired: metadata.timeoutFired,
    ...(metadata.effectiveTimeoutMs != null ? { effectiveTimeoutMs: metadata.effectiveTimeoutMs } : {}),
  };
}
