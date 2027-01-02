import { readInstructionsFile } from "@paperclipai/adapter-utils/folder-files";
import fs from "node:fs/promises";
import path from "node:path";
import {
  Agent,
  type AgentOptions,
  type ModelSelection,
  type Run,
  type RunResult,
  type SDKAgent,
  type SDKMessage,
} from "@cursor/sdk";
import type { AdapterExecutionContext, AdapterExecutionResult, AdapterInvocationMeta } from "@paperclipai/adapter-utils";
import {
  ADAPTER_DEFAULT_TIMEOUT_SEC,
  MAX_ADAPTER_TIMEOUT_MS,
  resolveAdapterTimeoutSec,
} from "@paperclipai/adapter-utils/adapter-timeout";
import {
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  asBoolean,
  asString,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  isForbiddenConfigEnvKey,
  joinPromptSections,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  hydrateFreshSessionHandoff,
  selectPaperclipPromptSections,
  selectInitialCommunicationGuidance,
  isPaperclipRecoveryWakePayload,
  renderTemplate,
} from "@paperclipai/adapter-utils/server-utils";

type CursorCloudSession = {
  cursorAgentId: string;
  latestRunId?: string;
  /** A run that already hit the wall-clock deadline. Never used for reattach. */
  timedOutRunId?: string;
  runtime: "cloud";
  envType?: "cloud" | "pool" | "machine";
  envName?: string;
  repos: Array<{ url: string; startingRef?: string; prUrl?: string }>;
};

type CursorCloudEvent =
  | { type: "cursor_cloud.init"; sessionId: string; agentId: string; runId?: string; model?: string }
  | { type: "cursor_cloud.status"; status: string; message?: string }
  | { type: "cursor_cloud.message"; message: SDKMessage }
  | {
      type: "cursor_cloud.result";
      status: string;
      result?: string;
      model?: string;
      durationMs?: number;
      git?: unknown;
      error?: string;
    };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asStringEnvMap(value: unknown): Record<string, string> {
  const parsed = parseObject(value);
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (isForbiddenConfigEnvKey(key)) continue;
    if (typeof entry === "string") {
      env[key] = entry;
    } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      if (rec.type === "plain" && typeof rec.value === "string") env[key] = rec.value;
    }
  }
  return env;
}

function normalizeEnvType(raw: string): "cloud" | "pool" | "machine" {
  const value = raw.trim().toLowerCase();
  if (value === "pool" || value === "machine") return value;
  return "cloud";
}

function trimNullable(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

function toModelSelection(rawModel: string): ModelSelection | undefined {
  const model = rawModel.trim();
  return model ? { id: model } : undefined;
}

function toSummary(result: RunResult): string | null {
  const direct = trimNullable(result.result);
  if (direct) return firstNonEmptyLine(direct);
  return null;
}

// Compatibility contract for the exactly pinned @cursor/sdk 1.2.0 CloudRun.
// Agent.getRun returns an unowned handle: SDKAgent disposal cannot close its
// stream. These two concrete methods are not part of the public Run interface.
// In 1.2.0 abortClientStream synchronously aborts the local stream controller;
// disposeClientStream aborts again and waits at most 2s for its producer. Neither
// method requests remote cancellation. Check both before starting any stream or
// wait; iterator.return() alone would only close the public message consumer.
type OwnedAttachedCursorRun = Run & {
  abortClientStream: () => void;
  disposeClientStream: () => Promise<void>;
};

const ATTACHED_STREAM_DISPOSE_TIMEOUT_MS = 2_500;
const ATTACHED_STREAM_CLEANUP_UNAVAILABLE =
  "Cursor cloud reattach requires the pinned SDK 1.2.0 local stream cleanup contract.";

class CursorStreamCleanupUnavailableError extends Error {
  constructor() {
    super(ATTACHED_STREAM_CLEANUP_UNAVAILABLE);
    this.name = "CursorStreamCleanupUnavailableError";
  }
}

function ownAttachedCursorRun(run: Run): OwnedAttachedCursorRun {
  const candidate = run as Run & Partial<OwnedAttachedCursorRun>;
  if (typeof candidate.abortClientStream !== "function"
    || typeof candidate.disposeClientStream !== "function") {
    throw new CursorStreamCleanupUnavailableError();
  }
  return candidate as OwnedAttachedCursorRun;
}

async function disposeAttachedCursorRun(run: OwnedAttachedCursorRun): Promise<void> {
  // Abort locally before awaiting anything, including a possibly hung remote
  // cancel. Always try dispose as well if an unexpected synchronous abort fails.
  try {
    run.abortClientStream();
  } catch {
    // The exact SDK implementation does not throw; dispose is a second attempt.
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const disposed = Promise.resolve().then(() => run.disposeClientStream()).catch(() => undefined);
  try {
    await Promise.race([
      disposed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ATTACHED_STREAM_DISPOSE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForCursorRun(
  run: Run,
  timeoutSec: number,
): Promise<{ timedOut: true } | { timedOut: false; result: RunResult }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutSec * 1000);
  });
  const waited = run.wait().then(
    (result) => ({ timedOut: false as const, result }),
    (error: unknown) => Promise.reject(error),
  );
  void waited.catch(() => undefined);
  try {
    const outcome = await Promise.race([waited, timeout]);
    if (outcome.timedOut) {
      const cancel = (run as Run & { cancel?: () => Promise<unknown> | unknown }).cancel;
      if (typeof cancel === "function") {
        // Do not await cancel. A hung SDK cancel must not keep the heartbeat alive
        // after the wall-clock deadline has already fired.
        void Promise.resolve()
          .then(() => cancel.call(run))
          .catch(() => undefined);
      }
      return { timedOut: true };
    }
    return outcome;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function cursorCloudTimeoutResult(input: {
  timeoutSec: number;
  session: CursorCloudSession | null;
  run: Run | null;
  envType: CursorCloudSession["envType"];
  envName: string | null;
  repos: CursorCloudSession["repos"];
}): AdapterExecutionResult {
  const { timeoutSec, session, run, envType, envName, repos } = input;
  const timedOutRunId = run?.id ?? session?.timedOutRunId ?? session?.latestRunId;
  // Keep the agent and environment so the next heartbeat can resume, but do
  // not store latestRunId. getAttachedRun would otherwise wait on this run
  // again when cancel hangs or loses the dispose race.
  const nextSession: CursorCloudSession | null = (run || session)
    ? {
        cursorAgentId: run?.agentId ?? session!.cursorAgentId,
        runtime: "cloud",
        envType: envType ?? session?.envType ?? "cloud",
        ...(envName ? { envName } : session?.envName ? { envName: session.envName } : {}),
        repos: repos.length > 0 ? repos : session?.repos ?? [],
        ...(timedOutRunId ? { timedOutRunId } : {}),
      }
    : null;
  return {
    exitCode: 1,
    signal: null,
    timedOut: true,
    errorCode: "cursor_cloud_timeout",
    errorMessage: `Cursor cloud run timed out after ${timeoutSec}s.`,
    sessionId: nextSession?.cursorAgentId ?? null,
    sessionDisplayId: nextSession?.cursorAgentId ?? null,
    sessionParams: nextSession,
    provider: "cursor",
    biller: "cursor",
    billingType: "api",
    costUsd: null,
    clearSession: false,
    resultJson: {
      status: "timeout",
      ...(run ? { cursorRunId: run.id, cursorAgentId: run.agentId } : {}),
      timeoutSec,
    },
  };
}

function formatRunError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) return err.message.trim();
  return String(err);
}

function buildWakeEnv(ctx: AdapterExecutionContext, configEnv: Record<string, string>): Record<string, string> {
  const { runId, agent, context, authToken } = ctx;
  const env: Record<string, string> = {
    ...configEnv,
    // The selected managed cloud host is trusted with this persistent identity,
    // just like a managed local host (see doc/AGENT-IDENTITY.md).
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
    PAPERCLIP_RUN_ID: runId,
  };
  // PAPERCLIP_API_KEY is never accepted from config — the harness-minted run
  // token is the only source of Paperclip API identity.
  delete env.PAPERCLIP_API_KEY;
  // Wake context travels in the prompt; a configured copy can exceed spawn limits.
  delete env.PAPERCLIP_WAKE_PAYLOAD_JSON;

  const wakeTaskId = trimNullable(context.taskId) ?? trimNullable(context.issueId);
  const wakeReason = trimNullable(context.wakeReason);
  const wakeCommentId = trimNullable(context.wakeCommentId) ?? trimNullable(context.commentId);
  const approvalId = trimNullable(context.approvalId);
  const approvalStatus = trimNullable(context.approvalStatus);
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);

  if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
  if (authToken) {
    env.PAPERCLIP_API_KEY = authToken;
  }

  // cursor_cloud runs remotely in Cursor's cloud and is intentionally not
  // issued a Paperclip run JWT (registry: supportsLocalAgentJwt=false).
  // buildPaperclipEnv always sets PAPERCLIP_API_URL, defaulting to the local
  // runtime host — which a remote worker can neither reach nor authenticate
  // against, so any agent-initiated Paperclip API call would fail with a 401
  // (or be unreachable) and add noise. When there is no usable key, drop the
  // callback wiring so cloud-side Paperclip tools degrade to a clean no-op.
  // Run results are delivered server-side via the Cursor Agent SDK (getRun /
  // wait), not through this callback, so nothing is lost.
  if (!trimNullable(env.PAPERCLIP_API_KEY)) {
    delete env.PAPERCLIP_API_URL;
    delete env.PAPERCLIP_API_BRIDGE_MODE;
  }

  const workspace = parseObject(context.paperclipWorkspace);
  const workspaceMappings: Array<[string, unknown]> = [
    ["PAPERCLIP_WORKSPACE_CWD", workspace.cwd],
    ["PAPERCLIP_WORKSPACE_SOURCE", workspace.source],
    ["PAPERCLIP_WORKSPACE_ID", workspace.workspaceId],
    ["PAPERCLIP_WORKSPACE_REPO_URL", workspace.repoUrl],
    ["PAPERCLIP_WORKSPACE_REPO_REF", workspace.repoRef],
    ["PAPERCLIP_WORKSPACE_BRANCH", workspace.branch],
    ["PAPERCLIP_WORKSPACE_WORKTREE_PATH", workspace.worktreePath],
    ["AGENT_HOME", workspace.agentHome],
  ];
  for (const [key, value] of workspaceMappings) {
    const normalized = trimNullable(value);
    if (normalized) env[key] = normalized;
  }

  delete env.CURSOR_API_KEY;
  // Cursor rejects the entire request when any envVars value is empty.
  // Paperclip may use empty values to unset optional host credentials; remote
  // workers do not inherit those host variables, so omit the empty entries.
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value.length > 0));
}

async function buildInstructionsPrefix(
  ctx: AdapterExecutionContext,
): Promise<{ prefix: string; notes: string[]; chars: number }> {
  const { config, onLog } = ctx;
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  if (!instructionsFilePath) {
    return { prefix: "", notes: [], chars: 0 };
  }

  try {
    const contents = await readInstructionsFile(ctx, instructionsFilePath);
    const instructionsDir = `${path.dirname(instructionsFilePath)}/`;
    const prefix = `${contents.trim()}\n\nThe above agent instructions were loaded from ${instructionsFilePath}. Resolve any relative file references from ${instructionsDir}.\n`;
    return {
      prefix,
      chars: prefix.length,
      notes: [
        `Loaded agent instructions from ${instructionsFilePath}`,
        `Prepended instructions + path directive to prompt (relative references from ${instructionsDir}).`,
      ],
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await onLog(
      "stderr",
      `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
    );
    return {
      prefix: "",
      chars: 0,
      notes: [
        `Configured instructionsFilePath ${instructionsFilePath}, but file could not be read; continuing without injected instructions.`,
      ],
    };
  }
}

function renderPaperclipEnvNote(env: Record<string, string>): string {
  const keys = Object.keys(env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort();
  if (keys.length === 0) return "";
  return [
    "Paperclip runtime note:",
    `The following PAPERCLIP_* environment variables are available in the cloud agent shell: ${keys.join(", ")}`,
    "Use them directly instead of assuming they are absent.",
  ].join("\n");
}

function readSession(params: Record<string, unknown> | null): CursorCloudSession | null {
  if (!params) return null;
  const record = asRecord(params);
  if (!record) return null;
  const cursorAgentId =
    trimNullable(record.cursorAgentId) ??
    trimNullable(record.agentId) ??
    trimNullable(record.sessionId);
  if (!cursorAgentId) return null;
  const timedOutRunId = trimNullable(record.timedOutRunId) ?? undefined;
  const storedLatestRunId = trimNullable(record.latestRunId) ?? trimNullable(record.runId) ?? undefined;
  // A timed-out run must not be waited on again. Drop it even if an older
  // result stored the same id as latestRunId.
  const latestRunId = storedLatestRunId && storedLatestRunId !== timedOutRunId
    ? storedLatestRunId
    : undefined;
  const envType = trimNullable(record.envType);
  const envName = trimNullable(record.envName);
  const reposValue = Array.isArray(record.repos) ? record.repos : [];
  const repos = reposValue
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map((entry) => ({
      url: asString(entry.url, "").trim(),
      startingRef: trimNullable(entry.startingRef) ?? undefined,
      prUrl: trimNullable(entry.prUrl) ?? undefined,
    }))
    .filter((entry) => entry.url.length > 0);
  return {
    cursorAgentId,
    ...(latestRunId ? { latestRunId } : {}),
    ...(timedOutRunId ? { timedOutRunId } : {}),
    runtime: "cloud",
    ...(envType ? { envType: normalizeEnvType(envType) } : {}),
    ...(envName ? { envName } : {}),
    repos,
  };
}

function sessionMatches(
  session: CursorCloudSession | null,
  envType: "cloud" | "pool" | "machine",
  envName: string | null,
  repos: Array<{ url: string; startingRef?: string; prUrl?: string }>,
): boolean {
  if (!session) return false;
  if ((session.envType ?? "cloud") !== envType) return false;
  if ((session.envName ?? null) !== envName) return false;
  if (session.repos.length !== repos.length) return false;
  return session.repos.every((repo, index) => {
    const next = repos[index];
    return repo.url === next.url
      && (repo.startingRef ?? null) === (next.startingRef ?? null)
      && (repo.prUrl ?? null) === (next.prUrl ?? null);
  });
}

function buildAgentOptions(input: {
  apiKey: string;
  name: string;
  model?: ModelSelection;
  envType: "cloud" | "pool" | "machine";
  envName: string | null;
  repos: Array<{ url: string; startingRef?: string; prUrl?: string }>;
  workOnCurrentBranch: boolean;
  autoCreatePR: boolean;
  skipReviewerRequest: boolean;
  envVars: Record<string, string>;
}): AgentOptions {
  return {
    apiKey: input.apiKey,
    name: input.name,
    ...(input.model ? { model: input.model } : {}),
    cloud: {
      env: {
        type: input.envType,
        ...(input.envName ? { name: input.envName } : {}),
      },
      repos: input.repos,
      workOnCurrentBranch: input.workOnCurrentBranch,
      autoCreatePR: input.autoCreatePR,
      skipReviewerRequest: input.skipReviewerRequest,
      envVars: input.envVars,
    },
  };
}

function eventLine(event: CursorCloudEvent): string {
  return `${JSON.stringify(event)}\n`;
}

async function emitMessage(onLog: AdapterExecutionContext["onLog"], message: SDKMessage) {
  await onLog("stdout", eventLine({ type: "cursor_cloud.message", message }));
}

async function emitStatus(onLog: AdapterExecutionContext["onLog"], status: string, message?: string) {
  await onLog("stdout", eventLine({ type: "cursor_cloud.status", status, ...(message ? { message } : {}) }));
}

async function streamRun(run: Run, onLog: AdapterExecutionContext["onLog"]) {
  if (!run.supports("stream")) return;
  for await (const message of run.stream()) {
    await emitMessage(onLog, message);
  }
}

/**
 * Waits for the event stream to finish after the run result arrived, but only
 * until the same wall-clock deadline (at least a short grace period, never longer than the timeout itself). A stream
 * that never closes must not keep the heartbeat alive once the run is done.
 * Returns false when the stream was still open at the deadline.
 */
const STREAM_DRAIN_GRACE_MS = 5_000;

async function drainStreamWithinDeadline(
  streamPromise: Promise<void>,
  startedAtMs: number,
  timeoutSec: number,
): Promise<boolean> {
  const timeoutMs = timeoutSec * 1000;
  const remainingMs = Math.max(Math.min(STREAM_DRAIN_GRACE_MS, timeoutMs), timeoutMs - (Date.now() - startedAtMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(remainingMs, MAX_ADAPTER_TIMEOUT_MS));
  });
  try {
    return await Promise.race([streamPromise.then(() => true as const), expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getAttachedRun(input: {
  apiKey: string;
  session: CursorCloudSession | null;
}): Promise<Run | null> {
  const latestRunId = input.session?.latestRunId;
  const cursorAgentId = input.session?.cursorAgentId;
  if (!latestRunId || !cursorAgentId) return null;
  if (input.session?.timedOutRunId === latestRunId) return null;
  try {
    const run = await Agent.getRun(latestRunId, {
      runtime: "cloud",
      agentId: cursorAgentId,
      apiKey: input.apiKey,
    });
    return run.status === "running" ? run : null;
  } catch {
    return null;
  }
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onDispatch } = ctx;
  const envConfig = asStringEnvMap(config.env);
  const apiKey = asString(envConfig.CURSOR_API_KEY, "").trim();
  if (!apiKey) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: "CURSOR_API_KEY is required for cursor_cloud.",
      provider: "cursor",
      biller: "cursor",
      billingType: "api",
      clearSession: false,
    };
  }

  const workspace = parseObject(context.paperclipWorkspace);
  const repoUrl =
    asString(config.repoUrl, "").trim() ||
    asString(workspace.repoUrl, "").trim();
  if (!repoUrl) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: "cursor_cloud requires repoUrl in adapterConfig or workspace context.",
      provider: "cursor",
      biller: "cursor",
      billingType: "api",
      clearSession: false,
    };
  }

  const repoStartingRef =
    trimNullable(config.repoStartingRef) ??
    trimNullable(workspace.repoRef) ??
    undefined;
  const repoPullRequestUrl = trimNullable(config.repoPullRequestUrl) ?? undefined;
  const envType = normalizeEnvType(asString(config.runtimeEnvType, "cloud"));
  const envName = trimNullable(config.runtimeEnvName);
  const workOnCurrentBranch = asBoolean(config.workOnCurrentBranch, false);
  const autoCreatePR = asBoolean(config.autoCreatePR, false);
  const skipReviewerRequest = asBoolean(config.skipReviewerRequest, false);
  const model = toModelSelection(asString(config.model, ""));
  const timeoutSec = resolveAdapterTimeoutSec({
    configured: config.timeoutSec,
    adapterDefaultSec: ADAPTER_DEFAULT_TIMEOUT_SEC.cursor_cloud,
  }).timeoutSec;
  const repos = [{
    url: repoUrl,
    ...(repoStartingRef ? { startingRef: repoStartingRef } : {}),
    ...(repoPullRequestUrl ? { prUrl: repoPullRequestUrl } : {}),
  }];
  const remoteEnv = buildWakeEnv(ctx, envConfig);
  const session = readSession(runtime.sessionParams) ?? (runtime.sessionId
    ? {
        cursorAgentId: runtime.sessionId,
        runtime: "cloud" as const,
        repos,
      }
    : null);
  const canReuseSession = sessionMatches(session, envType, envName, repos);
  const promptTemplate = asString(config.promptTemplate, context.conversationMode === true
    ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
    : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE);
  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };
  const instructions = await buildInstructionsPrefix(ctx);
  await hydrateFreshSessionHandoff(ctx, { resumedSession: canReuseSession });
  const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
    resumedSession: canReuseSession,
    includeCommunicationGuidance: false,
  });
  const renderedBootstrapPrompt =
    !canReuseSession && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const renderedPrompt =
    (canReuseSession && wakePrompt.length > 0) || isPaperclipRecoveryWakePayload(context.paperclipWake)
      ? ""
      : renderTemplate(promptTemplate, templateData).trim();
  const paperclipEnvNote = renderPaperclipEnvNote(remoteEnv);
  const prompt = joinPromptSections([
    selectInitialCommunicationGuidance(context, { resumedSession: canReuseSession }),
    instructions.prefix,
    renderedBootstrapPrompt,
    wakePrompt,
    taskContextNote,
    paperclipEnvNote,
    renderedPrompt,
  ]);
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  const finalPrompt = joinPromptSections([prompt, sessionHandoffNote]);
  const promptMetrics = {
    promptChars: finalPrompt.length,
    instructionsChars: instructions.chars,
    bootstrapPromptChars: renderedBootstrapPrompt.length,
    wakePromptChars: wakePrompt.length,
    taskContextChars: taskContextNote.length,
    heartbeatPromptChars: renderedPrompt.length,
  };

  const agentOptions = buildAgentOptions({
    apiKey,
    name: `Paperclip ${agent.name}`,
    model,
    envType,
    envName,
    repos,
    workOnCurrentBranch,
    autoCreatePR,
    skipReviewerRequest,
    envVars: remoteEnv,
  });

  const commandNotes = [
    ...instructions.notes,
    canReuseSession
      ? `Reusing Cursor cloud agent session ${session?.cursorAgentId ?? "unknown"}`
      : "Creating a new Cursor cloud agent session",
    `Repository: ${repoUrl}${repoStartingRef ? ` @ ${repoStartingRef}` : ""}`,
    `Runtime target: ${envType}${envName ? ` (${envName})` : ""}`,
  ];

  if (onMeta) {
    const meta: AdapterInvocationMeta = {
      adapterType: "cursor_cloud",
      command: "@cursor/sdk",
      commandNotes,
      prompt: finalPrompt,
      promptMetrics,
      context: {
        cursorCloud: {
          envType,
          envName,
          repoUrl,
          repoStartingRef,
          repoPullRequestUrl,
          canReuseSession,
        },
      },
    };
    await onMeta(meta);
  }

  let sdkAgent: SDKAgent | null = null;
  let attachedRunOwner: OwnedAttachedCursorRun | null = null;
  let run: Run | null = null;
  let streamError: string | null = null;
  try {
    // This adapter has no local child process, so crossing into the first SDK
    // request is its dispatch boundary. Report it before any potentially
    // long-running remote reattach/create/send operation.
    onDispatch?.();
    const attachedRun = canReuseSession
      ? await getAttachedRun({ apiKey, session })
      : null;

    if (attachedRun) {
      // Register ownership before streamRun or wait can start a local producer.
      attachedRunOwner = ownAttachedCursorRun(attachedRun);
      await emitStatus(onLog, "running", `Reattached to existing Cursor run ${attachedRun.id}.`);
      await onLog("stdout", eventLine({
        type: "cursor_cloud.init",
        sessionId: attachedRun.agentId,
        agentId: attachedRun.agentId,
        runId: attachedRun.id,
        ...(model?.id ? { model: model.id } : {}),
      }));
      const priorStreamPromise = streamRun(attachedRun, onLog).catch((err) => {
        streamError = formatRunError(err);
      });
      const priorStartedAt = Date.now();
      if (attachedRun.supports("wait")) {
        const waited = await waitForCursorRun(attachedRun, timeoutSec);
        if (waited.timedOut) {
          await onLog("stderr", `[cursor-cloud] timed out after ${timeoutSec}s while waiting for ${attachedRun.id}\n`);
          void priorStreamPromise;
          return cursorCloudTimeoutResult({
            timeoutSec,
            session,
            run: attachedRun,
            envType,
            envName,
            repos,
          });
        }
      }
      if (!(await drainStreamWithinDeadline(priorStreamPromise, priorStartedAt, timeoutSec))) {
        await onLog("stderr", `[cursor-cloud] event stream for ${attachedRun.id} was still open at the deadline; continuing.\n`);
      }
      await disposeAttachedCursorRun(attachedRunOwner);
      attachedRunOwner = null;
      streamError = null;
      await emitStatus(
        onLog,
        "running",
        `Prior Cursor run ${attachedRun.id} finished; sending heartbeat follow-up so this wake's context is not dropped.`,
      );
    }

    sdkAgent = canReuseSession && session
      ? await Agent.resume(session.cursorAgentId, agentOptions)
      : await Agent.create(agentOptions);
    run = await sdkAgent.send(finalPrompt, {
      ...(model ? { model } : {}),
    });
    await onLog("stdout", eventLine({
      type: "cursor_cloud.init",
      sessionId: sdkAgent.agentId,
      agentId: sdkAgent.agentId,
      runId: run.id,
      ...(model?.id ? { model: model.id } : {}),
    }));
    await emitStatus(onLog, "running", `Started Cursor run ${run.id}.`);

    const streamPromise = streamRun(run, onLog).catch((err) => {
      streamError = formatRunError(err);
    });
    const startedAt = Date.now();
    const waited = run.supports("wait")
      ? await waitForCursorRun(run, timeoutSec)
      : {
          timedOut: false as const,
          result: {
            id: run.id,
            status: run.status === "running" ? "error" : run.status,
            result: run.result,
            model: run.model,
            durationMs: run.durationMs,
            git: run.git,
          },
        };
    if (waited.timedOut) {
      await onLog("stderr", `[cursor-cloud] timed out after ${timeoutSec}s while waiting for ${run.id}\n`);
      void streamPromise;
      return cursorCloudTimeoutResult({
        timeoutSec,
        session,
        run,
        envType,
        envName,
        repos,
      });
    }
    const result = waited.result;
    if (!(await drainStreamWithinDeadline(streamPromise, startedAt, timeoutSec))) {
      await onLog("stderr", `[cursor-cloud] event stream for ${run.id} was still open at the deadline; using the run result.\n`);
    }

    const modelId = result.model?.id ?? model?.id ?? null;
    await onLog("stdout", eventLine({
      type: "cursor_cloud.result",
      status: result.status,
      ...(result.result ? { result: result.result } : {}),
      ...(modelId ? { model: modelId } : {}),
      ...(typeof result.durationMs === "number" ? { durationMs: result.durationMs } : {}),
      ...(result.git ? { git: result.git } : {}),
      ...(streamError ? { error: streamError } : {}),
    }));

    const nextSession: CursorCloudSession = {
      cursorAgentId: run.agentId,
      latestRunId: result.id,
      runtime: "cloud",
      envType,
      ...(envName ? { envName } : {}),
      repos,
    };
    const isError = result.status !== "finished";
    return {
      exitCode: isError ? 1 : 0,
      signal: null,
      timedOut: false,
      errorMessage: isError ? (trimNullable(result.result) ?? streamError ?? `Cursor run ${result.status}`) : null,
      sessionId: run.agentId,
      sessionDisplayId: run.agentId,
      sessionParams: nextSession,
      provider: "cursor",
      biller: "cursor",
      billingType: "api",
      model: modelId,
      costUsd: null,
      summary: toSummary(result),
      resultJson: {
        status: result.status,
        cursorAgentId: run.agentId,
        cursorRunId: result.id,
        envType,
        envName,
        repos,
        ...(result.result ? { result: result.result } : {}),
        ...(result.git ? { git: result.git } : {}),
        ...(typeof result.durationMs === "number" ? { durationMs: result.durationMs } : {}),
        ...(streamError ? { streamError } : {}),
      },
      clearSession: false,
    };
  } catch (err) {
    const error = formatRunError(err);
    const reason = !model && error.includes("[invalid_model]")
      ? `${error} Cursor rejected its configured default model. Choose an available default at https://cursor.com/dashboard/cloud-agents or set this agent's model explicitly.`
      : error.includes("Failed to determine repository default branch")
        ? `${error} Verify that Cursor's GitHub integration can access ${repoUrl} at https://cursor.com/dashboard/cloud-agents. If the repository has no default branch, configure a starting branch for this agent.`
        : error;
    if (run) {
      await onLog("stdout", eventLine({
        type: "cursor_cloud.result",
        status: "error",
        error: reason,
      }));
    }
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: reason,
      ...(err instanceof CursorStreamCleanupUnavailableError
        ? { errorCode: "cursor_cloud_stream_cleanup_unavailable" }
        : {}),
      sessionId: session?.cursorAgentId ?? null,
      sessionDisplayId: session?.cursorAgentId ?? null,
      sessionParams: session,
      provider: "cursor",
      biller: "cursor",
      billingType: "api",
      costUsd: null,
      clearSession: false,
      resultJson: {
        status: "error",
        ...(run ? { cursorRunId: run.id } : {}),
        ...(session?.cursorAgentId ? { cursorAgentId: session.cursorAgentId } : {}),
        error: reason,
      },
    };
  } finally {
    if (attachedRunOwner) await disposeAttachedCursorRun(attachedRunOwner);
    if (sdkAgent) {
      try {
        await sdkAgent[Symbol.asyncDispose]();
      } catch {
        // Best effort only.
      }
    }
  }
}
