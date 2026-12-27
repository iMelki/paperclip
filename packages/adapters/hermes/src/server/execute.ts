/**
 * Server-side execution logic for the Hermes Agent adapter.
 *
 * Spawns `hermes chat -q "..." -Q` as a child process, streams output,
 * and returns structured results to Paperclip.
 *
 * Verified CLI flags (hermes chat):
 *   -q/--query         single query (non-interactive)
 *   -Q/--quiet         quiet mode (no banner/spinner, only response + session_id)
 *   -m/--model         model name (e.g. anthropic/claude-sonnet-4)
 *   -t/--toolsets      comma-separated toolsets to enable
 *   --provider         inference provider (auto, openrouter, nous, etc.)
 *   -r/--resume        resume session by ID
 *   -w/--worktree      isolated git worktree
 *   -v/--verbose       verbose output
 *   --checkpoints      filesystem checkpoints
 *   --yolo             bypass dangerous-command approval prompts (agents have no TTY)
 *   --source           session source tag for filtering
 */

import { readInstructionsFile } from "@paperclipai/adapter-utils/folder-files";
import fs from "node:fs/promises";
import path from "node:path";

import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
  UsageSummary,
} from "@paperclipai/adapter-utils";
import { resolveAdapterTimeoutSec } from "@paperclipai/adapter-utils/adapter-timeout";

import {
  runChildProcess,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  renderTemplate,
  ensureAbsoluteDirectory,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  joinPromptSections,
  selectPaperclipPromptSections,
  stringifyPaperclipWakePayload,
  isPaperclipRecoveryWakePayload,
} from "@paperclipai/adapter-utils/server-utils";

import {
  HERMES_CLI,
  DEFAULT_TIMEOUT_SEC,
  DEFAULT_GRACE_SEC,
  DEFAULT_MODEL,
  VALID_PROVIDERS,
} from "../shared/constants.js";

import {
  detectModel,
  resolveProvider,
} from "./detect-model.js";
import { reconcileHermesPaperclipSkills, resolveHermesOperationalSkillPreload } from "./skills.js";
import {
  computeRunUsage, readHermesSessionUsage, readUsageBaseline, USAGE_UNAVAILABLE_TEXT,
  type HermesSessionUsage, type UsageUnavailableReason,
} from "./usage.js";
import { resolveStrictHermesIsolation } from "./strict-isolation.js";
import { apiBaseOf, resolveConfiguredApiUrl } from "./api-url.js";

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function cfgString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function cfgNumber(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}
function cfgBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}
function cfgStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((i) => typeof i === "string")
    ? (v as string[])
    : undefined;
}
function cfgEnvString(v: unknown): string | undefined {
  if (typeof v === "string" && v.length > 0) return v;
  if (v && typeof v === "object" && "value" in v) {
    const value = (v as { value?: unknown }).value;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }
  return undefined;
}

export function resolveHermesCommand(config: Record<string, unknown>): string {
  return cfgString(config.hermesCommand) || cfgString(config.command) || HERMES_CLI;
}

// ---------------------------------------------------------------------------
// Wake-up prompt builder
// ---------------------------------------------------------------------------

const HERMES_RUNTIME_IDENTITY_TEMPLATE = [
  'You are "{{agent.name}}", an AI agent employee in a Paperclip-managed company.',
  "",
  "Paperclip runtime identity:",
  "- Agent ID: {{agent.id}}",
  "- Company ID: {{agent.companyId}}",
  "- Run ID: {{run.id}}",
  "- API base: {{paperclipApiUrl}}",
].join("\n");

// Hermes applies this overlay at each API call, including after compaction,
// without storing it in conversation history. Keep run/task deltas in -q.
export const HERMES_SYSTEM_PROMPT_TEMPLATE = [
  "Paperclip API guidance:",
  "- Use `curl` from the terminal for Paperclip API calls; browser/web extraction tools may not reach localhost.",
  "- Use `$PAPERCLIP_API_URL`, `$PAPERCLIP_API_KEY`, and `$PAPERCLIP_RUN_ID`; do not hard-code local ports or copy secrets into comments.",
  "- Never put `$PAPERCLIP_API_KEY` on a command line: the shell expands it into the process arguments, which other processes can read.",
  "- Send the authorization and run-id headers from a private header file written with the `printf` builtin, as in the pattern below (`curl -H @file`).",
  "- For multiline comments or status updates, preserve newlines with `jq --arg` or a heredoc-fed helper rather than hand-escaping JSON.",
  "",
  "Safe multiline update pattern:",
  "```bash",
  "api=\"${PAPERCLIP_API_URL%/}\"",
  "case \"$api\" in */api) ;; *) api=\"$api/api\" ;; esac",
  "",
  "body=$(cat <<'MD'",
  "Summary line",
  "",
  "- Detail one",
  "- Detail two",
  "MD",
  ")",
  "hdr=\"$(mktemp)\"; trap 'rm -f \"$hdr\"' EXIT",
  "printf 'Authorization: Bearer %s\\nX-Paperclip-Run-Id: %s\\n' \"$PAPERCLIP_API_KEY\" \"$PAPERCLIP_RUN_ID\" > \"$hdr\"",
  "jq -n --arg status done --arg comment \"$body\" '{status:$status, comment:$comment}' | \\",
  "  curl -sS -X PATCH \"$api/issues/$PAPERCLIP_TASK_ID\" \\",
  "    -H @\"$hdr\" \\",
  "    -H \"Content-Type: application/json\" \\",
  "    --data-binary @-",
  "rm -f \"$hdr\"",
  "```",
  "",
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
].join("\n");

function renderConditionalSections(template: string, vars: Record<string, unknown>): string {
  const isTruthy = (key: string) => {
    if (key === "noTask") return !vars.taskId;
    const value = vars[key];
    if (Array.isArray(value)) return value.length > 0;
    return Boolean(value);
  };
  return template.replace(
    /\{\{#([a-zA-Z0-9_.-]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
    (_match, key: string, body: string) => (isTruthy(key) ? body : ""),
  );
}

export function buildPrompt(
  ctx: AdapterExecutionContext,
  config: Record<string, unknown>,
  options: { resumedSession?: boolean; paperclipApiUrl?: string } = {},
): string {
  const context = (ctx as any).context || {};
  const template = cfgString(config.promptTemplate);
  const taskId = cfgString(context.taskId) || cfgString(context.issueId) || cfgString(ctx.config?.taskId);
  const taskTitle = cfgString(context.taskTitle) || cfgString(ctx.config?.taskTitle) || "";
  const taskBody = cfgString(context.taskBody) || cfgString(ctx.config?.taskBody) || "";
  const commentId = cfgString(context.commentId) || cfgString(context.wakeCommentId) || cfgString(ctx.config?.commentId) || "";
  const wakeReason = cfgString(context.wakeReason) || cfgString(ctx.config?.wakeReason) || "";
  const agentName = ctx.agent?.name || "Hermes Agent";
  const companyName = cfgString(context.companyName) || cfgString(ctx.config?.companyName) || "";
  const projectName = cfgString(context.projectName) || cfgString(ctx.config?.projectName) || "";

  // Build API URL — ensure it has the /api path
  // A configured override must be loopback; the same validated value feeds the child environment.
  let paperclipApiUrl =
    options.paperclipApiUrl ||
    (() => { const origin = resolveConfiguredApiUrl(config.paperclipApiUrl); return origin ? apiBaseOf(origin) : ""; })() ||
    process.env.PAPERCLIP_API_URL ||
    "http://127.0.0.1:3100/api";
  // Ensure /api suffix
  if (!paperclipApiUrl.endsWith("/api")) {
    paperclipApiUrl = paperclipApiUrl.replace(/\/+$/, "") + "/api";
  }

  const { taskContextNote: taskContextMarkdown, wakePrompt } = selectPaperclipPromptSections(context, {
    resumedSession: options.resumedSession === true,
    includeCommunicationGuidance: true,
  });
  // Keep the historical variable available to custom templates. Automatic
  // assembly uses the ownership-aware assignment variant below.
  const paperclipTaskMarkdown = cfgString(context.paperclipTaskMarkdown)?.trim() || "";
  const sessionHandoffMarkdown = cfgString(context.paperclipSessionHandoffMarkdown)?.trim() || "";
  const wakePayloadJson = stringifyPaperclipWakePayload(context.paperclipWake) || "";

  const vars: Record<string, unknown> = {
    agentId: ctx.agent?.id || "",
    agentName,
    companyId: ctx.agent?.companyId || "",
    companyName,
    runId: ctx.runId || "",
    agent: ctx.agent || {},
    company: { id: ctx.agent?.companyId || "", name: companyName },
    run: { id: ctx.runId || "", source: "on_demand" },
    context,
    taskId: taskId || "",
    taskTitle,
    taskBody,
    commentId,
    wakeReason,
    projectName,
    paperclipApiUrl,
    paperclipWakePrompt: wakePrompt,
    paperclipTaskMarkdown,
    taskContext: paperclipTaskMarkdown,
    taskContextMarkdown,
    paperclipWakeJson: wakePayloadJson,
    wakePayloadJson,
    paperclipApiKeyEnv: "PAPERCLIP_API_KEY",
    paperclipRunIdEnv: "PAPERCLIP_RUN_ID",
  };

  const rendered = template && !isPaperclipRecoveryWakePayload(context.paperclipWake)
    ? renderTemplate(renderConditionalSections(template, vars), vars)
    : "";
  return joinPromptSections([
    renderTemplate(HERMES_RUNTIME_IDENTITY_TEMPLATE, vars),
    wakePrompt,
    sessionHandoffMarkdown,
    taskContextMarkdown,
    rendered,
  ]);
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

/** Regex to extract session ID from Hermes quiet-mode output: "session_id: <id>" */
const SESSION_ID_REGEX = /^session_id:\s*(\S+)/m;

/** Regex for legacy session output format */
const SESSION_ID_REGEX_LEGACY = /session[_ ](?:id|saved)[:\s]+([a-zA-Z0-9_-]+)/i;

/** Regex to extract token usage from Hermes output. */
const TOKEN_USAGE_REGEX =
  /tokens?[:\s]+(\d+)\s*(?:input|in)\b.*?(\d+)\s*(?:output|out)\b/i;

/** Regex to extract cost from Hermes output. */
const COST_REGEX = /(?:cost|spent)[:\s]*\$?([\d.]+)/i;

interface ParsedOutput {
  sessionId?: string;
  response?: string;
  usage?: UsageSummary;
  costUsd?: number;
  errorMessage?: string;
}

// ---------------------------------------------------------------------------
// Response cleaning
// ---------------------------------------------------------------------------

/** Strip noise lines from a Hermes response (tool output, system messages, etc.) */
function cleanResponse(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return true; // keep blank lines for paragraph separation
      if (t.startsWith("[tool]") || t.startsWith("[hermes]") || t.startsWith("[paperclip]")) return false;
      if (t.startsWith("session_id:")) return false;
      if (t.replace(/\x1b\[[0-9;]*m/g, "").startsWith("│")) return false;
      if (/^\[\d{4}-\d{2}-\d{2}T/.test(t)) return false;
      if (/^\[done\]\s*┊/.test(t)) return false;
      if (/^┊\s*[\p{Emoji_Presentation}]/u.test(t) && !/^┊\s*💬/.test(t)) return false;
      if (/^\p{Emoji_Presentation}\s*(Completed|Running|Error)?\s*$/u.test(t)) return false;
      return true;
    })
    .map((line) => {
      let t = line.replace(/^[\s]*┊\s*💬\s*/, "").trim();
      t = t.replace(/^\[done\]\s*/, "").trim();
      return t;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

function parseHermesOutput(stdout: string, stderr: string): ParsedOutput {
  const combined = stdout + "\n" + stderr;
  const result: ParsedOutput = {};

  // In quiet mode, Hermes outputs:
  //   <response text>
  //
  //   session_id: <id>
  const sessionMatch = stdout.match(SESSION_ID_REGEX);
  if (sessionMatch?.[1]) {
    result.sessionId = sessionMatch?.[1] ?? null;
    // The response is everything before the session_id line
    const sessionLineIdx = stdout.lastIndexOf("\nsession_id:");
    if (sessionLineIdx > 0) {
      result.response = cleanResponse(stdout.slice(0, sessionLineIdx));
    }
  } else {
    // Legacy format (non-quiet mode)
    const legacyMatch = combined.match(SESSION_ID_REGEX_LEGACY);
    if (legacyMatch?.[1]) {
      result.sessionId = legacyMatch?.[1] ?? null;
    }
    // In non-quiet mode, extract clean response from stdout by
    // filtering out tool lines, system messages, and noise
    const cleaned = cleanResponse(stdout);
    if (cleaned.length > 0) {
      result.response = cleaned;
    }
  }

  // Extract token usage
  const usageMatch = combined.match(TOKEN_USAGE_REGEX);
  if (usageMatch) {
    result.usage = {
      inputTokens: parseInt(usageMatch[1], 10) || 0,
      outputTokens: parseInt(usageMatch[2], 10) || 0,
    };
  }

  // Extract cost
  const costMatch = combined.match(COST_REGEX);
  if (costMatch?.[1]) {
    const cost = parseFloat(costMatch[1]);
    if (Number.isFinite(cost)) {
      result.costUsd = cost;
    }
  }

  // Check for error patterns in stderr
  if (stderr.trim()) {
    const errorLines = stderr
      .split("\n")
      .filter((line) => /error|exception|traceback|failed/i.test(line))
      .filter((line) => !/INFO|DEBUG|warn/i.test(line)); // skip log-level noise
    if (errorLines.length > 0) {
      result.errorMessage = errorLines.slice(0, 5).join("\n");
    }
  }

  return result;
}

/** `auto`, and any provider-qualified auto router such as `openrouter/auto`, lets the provider pick the model. */
export function isAutoModel(model: string): boolean {
  return /^(?:[^/\s]+\/)?auto(?::\S*)?$/i.test(model.trim());
}

/**
 * The adapter binds the model, provider and profile it validated. A caller-supplied flag later on the
 * command line would override them, so any spelling of those flags (including argparse prefixes and
 * `--flag=value`) is refused in extraArgs.
 */
export function assertNoCompetingLaunchFlags(extraArgs: string[] | undefined): void {
  for (const arg of extraArgs ?? []) {
    const flag = arg.split("=", 1)[0];
    const longPrefix = flag.length > 2 && flag.startsWith("--");
    const competing =
      (longPrefix && ["--model", "--provider", "--profile"].some((name) => name.startsWith(flag))) ||
      /^-[A-Za-z]*[mp]/.test(flag) && !flag.startsWith("--");
    if (competing) {
      throw new Error(
        `Hermes adapter forbids ${JSON.stringify(flag)} in extraArgs: the model, provider and profile `
        + "come from adapterConfig and must not be overridden.",
      );
    }
  }
}

/**
 * Reserved credential names. Windows environments are case-insensitive, so a differently cased copy
 * would reach the child unless every case variant is removed before the trusted values are injected.
 */
const RESERVED_CREDENTIAL_ENV = new Set(["HERMES_YOLO_MODE", "PAPERCLIP_API_KEY"]);

export function stripReservedCredentialEnv(env: Record<string, string>): void {
  for (const key of Object.keys(env)) {
    if (RESERVED_CREDENTIAL_ENV.has(key.toUpperCase())) delete env[key];
  }
}

// ---------------------------------------------------------------------------
// Main execute
// ---------------------------------------------------------------------------

export async function execute(
  ctx: AdapterExecutionContext,
): Promise<AdapterExecutionResult> {
  const config = (ctx.config ?? ctx.agent?.adapterConfig ?? {}) as Record<string, unknown>;
  const strictIsolation = config.strictIsolation === true
    ? await resolveStrictHermesIsolation(config)
    : null;

  // ── Resolve configuration ──────────────────────────────────────────────
  const hermesCmd = resolveHermesCommand(config);
  const configuredModel = (cfgString(config.model) ?? "").trim();
  const model = configuredModel || DEFAULT_MODEL;
  // Fail closed: with no model, or "auto", the provider (OpenRouter in particular) chooses the model
  // per call, so it is not known which model receives the agent's instructions or what a run costs.
  // OpenRouter's provider-qualified router ("openrouter/auto") delegates the choice just the same.
  if (!configuredModel || isAutoModel(configuredModel)) {
    throw new Error(
      "hermes_local requires an explicit model (not unset, \"auto\" or a provider's auto router) so the "
      + "model that receives the agent's instructions is known; set adapterConfig.model and adapterConfig.provider.",
    );
  }
  assertNoCompetingLaunchFlags(cfgStringArray(config.extraArgs));
  // One validated API URL for both the prompt and the child environment (normal lane).
  // Strict isolation validates and sets its own URL; the normal lane validates here (a bare origin).
  const validatedApiUrl = strictIsolation ? null : resolveConfiguredApiUrl(config.paperclipApiUrl);
  const timeoutSec = strictIsolation?.timeoutSec ?? resolveAdapterTimeoutSec({
    configured: config.timeoutSec,
    adapterDefaultSec: DEFAULT_TIMEOUT_SEC,
  }).timeoutSec;
  const graceSec = cfgNumber(config.graceSec) || DEFAULT_GRACE_SEC;
  const maxTurns = strictIsolation?.maxTurns ?? cfgNumber(config.maxTurnsPerRun);
  const toolsets = cfgString(config.toolsets) || cfgStringArray(config.enabledToolsets)?.join(",");
  const extraArgs = cfgStringArray(config.extraArgs);
  const persistSession = cfgBoolean(config.persistSession) !== false;
  const worktreeMode = cfgBoolean(config.worktreeMode) === true;
  const checkpoints = cfgBoolean(config.checkpoints) === true;
  const prevSessionId = cfgString(
    (ctx.runtime?.sessionParams as Record<string, unknown> | null)?.sessionId,
  );
  const canResumeSession = persistSession && Boolean(prevSessionId);

  // The server adds this runtime inventory at the run boundary. Requiring the
  // marker avoids touching a developer's real Hermes home in direct unit or
  // library calls that did not opt into Paperclip runtime skills.
  let preloadSkillName: string | null = null;
  if (Object.prototype.hasOwnProperty.call(config, "paperclipRuntimeSkills")) {
    try {
      // Link where the child will actually read skills: strict isolation uses its own profile home;
      // the normal lane uses the environment the child inherits plus the adapter env block.
      const selectedSkills = await reconcileHermesPaperclipSkills(config, undefined, {
        ...(strictIsolation ? { strict: { root: strictIsolation.root, profile: strictIsolation.profile } } : {}),
      });
      preloadSkillName = await resolveHermesOperationalSkillPreload(config, selectedSkills);
      if (selectedSkills.length > 0) {
        await ctx.onLog(
          "stdout",
          `[hermes] Reconciled ${selectedSkills.length} Paperclip-managed skill(s) into the Hermes skills home.\n`,
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await ctx.onLog("stderr", `[hermes] Cannot start without the required Paperclip-managed skills: ${reason}\n`);
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        provider: cfgString(config.provider) || null,
        model,
        errorMessage: `Hermes cannot start: ${reason}`,
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      };
    }
  }

  // ── Resolve provider (defense in depth) ────────────────────────────────
  // Priority chain:
  //   1. Explicit provider in adapterConfig (user override)
  //   2. Provider from ~/.hermes/config.yaml (detected at runtime)
  //   3. Provider inferred from model name prefix
  //   4. "auto" (let Hermes decide)
  //
  // This ensures that even if the agent was created before provider tracking
  // was added, or if the model was changed without updating provider, the
  // correct provider is still used.
  let detectedConfig: Awaited<ReturnType<typeof detectModel>> | null = null;
  const explicitProvider = cfgString(config.provider);

  if (!explicitProvider && !strictIsolation) {
    try {
      detectedConfig = await detectModel();
    } catch {
      // Non-fatal — detection failure shouldn't block execution
    }
  }

  const { provider: resolvedProvider, resolvedFrom } = resolveProvider({
    explicitProvider,
    detectedProvider: detectedConfig?.provider,
    detectedModel: detectedConfig?.model,
    detectedBaseUrl: detectedConfig?.baseUrl,
    detectedHasApiKey: detectedConfig?.hasApiKey,
    detectedApiMode: detectedConfig?.apiMode,
    model,
  });
  if (resolvedProvider === "auto") {
    throw new Error(
      "hermes_local could not bind a provider for this model (resolved to \"auto\"); set adapterConfig.provider.",
    );
  }

  // ── Load agent instructions file (Paperclip instruction bundles) ──────
  // Paperclip can materialize managed instructions into instructionsFilePath;
  // when present, reapply that bundle through Hermes's native system overlay.
  const instructionsFilePath = cfgString(config.instructionsFilePath);
  let agentInstructions = "";
  if (instructionsFilePath) {
    try {
      agentInstructions = await readInstructionsFile(ctx, instructionsFilePath);
      const loadedInstructionsLength = agentInstructions.length;
      const instructionsFileDir = path.dirname(instructionsFilePath);
      agentInstructions += `\nThe above agent instructions were loaded from ${instructionsFilePath}. Resolve any relative file references from ${instructionsFileDir}/.`;
      await ctx.onLog(
        "stdout",
        `[hermes] Loaded agent instructions from ${instructionsFilePath} (${loadedInstructionsLength} chars)\n`,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // Non-fatal: log to stdout with an explicit "Warning:" prefix so the
      // Paperclip UI doesn't render this as a red error (stderr output is
      // surfaced as an error signal even when execution continues).
      await ctx.onLog(
        "stdout",
        `[hermes] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
    }
  }

  // ── Build prompt ───────────────────────────────────────────────────────
  const envApiUrl = strictIsolation || validatedApiUrl ? undefined
    : cfgEnvString((config.env as Record<string, unknown> | undefined)?.PAPERCLIP_API_URL);
  const promptApiUrl = validatedApiUrl ? apiBaseOf(validatedApiUrl) : envApiUrl;
  const prompt = buildPrompt(ctx, config, {
    resumedSession: canResumeSession,
    ...(promptApiUrl ? { paperclipApiUrl: promptApiUrl } : {}),
  });

  // ── Build command args ─────────────────────────────────────────────────
  // Use -Q (quiet) to get clean output: just response + session_id line
  const useQuiet = cfgBoolean(config.quiet) === true; // default false
  const args: string[] = strictIsolation
    ? ["--profile", strictIsolation.profile, "chat", "-q", prompt]
    : ["chat", "-q", prompt];
  if (useQuiet) args.push("-Q");

  if (model) {
    args.push("-m", model);
  }

  // Hermes' tool shell strips secrets. Preloading the operational Paperclip skill registers the
  // variables its frontmatter declares (API URL, run key, ids) so the agent's curl calls work.
  if (preloadSkillName) {
    args.push("-s", preloadSkillName);
  }

  // Always pass --provider when we have a resolved one (not "auto").
  // "auto" means Hermes will decide on its own — no need to pass it.
  if (resolvedProvider !== "auto") {
    args.push("--provider", resolvedProvider);
  }

  if (toolsets) {
    args.push("-t", toolsets);
  }

  if (maxTurns && maxTurns > 0) {
    args.push("--max-turns", String(maxTurns));
  }

  if (worktreeMode) args.push("-w");
  if (checkpoints) args.push("--checkpoints");
  if (cfgBoolean(config.verbose) === true) args.push("-v");

  // Tag sessions as "tool" source so they don't clutter the user's session history.
  // Requires hermes-agent >= PR #3255 (feat/session-source-tag).
  args.push("--source", "tool");

  // Do not bypass dangerous-command approval in an unattended process.
  // A caller-supplied extraArgs bypass is also rejected below.

  if (canResumeSession && prevSessionId) {
    args.push("--resume", prevSessionId);
  }

  if (extraArgs?.some((arg) => {
    const flag = arg.split("=", 1)[0];
    return flag.length > 2 && "--yolo".startsWith(flag);
  })) {
    throw new Error("Hermes adapter forbids --yolo in extraArgs");
  }
  if (extraArgs?.length) {
    args.push(...extraArgs);
  }

  // ── Build environment ──────────────────────────────────────────────────
  const userEnv = config.env as Record<string, string> | undefined;
  const inheritedEnv: Record<string, string> = {
    ...(strictIsolation?.env ?? (process.env as Record<string, string>)),
    ...(!strictIsolation && userEnv && typeof userEnv === "object" ? userEnv : {}),
  };
  // Remove every case variant of the reserved names before the trusted values are injected.
  stripReservedCredentialEnv(inheritedEnv);
  const env: Record<string, string> = {
    ...inheritedEnv,
    ...(strictIsolation ? {
      PAPERCLIP_AGENT_ID: ctx.agent.id,
      PAPERCLIP_COMPANY_ID: ctx.agent.companyId,
      PAPERCLIP_API_URL: strictIsolation.paperclipApiUrl,
    } : {
      ...buildPaperclipEnv(ctx.agent, ctx.agentIdentity),
      ...buildRuntimeToolsEnv(ctx.runtimeTools),
    }),
  };
  // A validated, adapter-configured loopback API URL wins over the server's own value, which may be a
  // tailnet or public address the tool shell cannot rely on. It stays the bare origin like every other
  // adapter; only the prompt text adds /api.
  if (validatedApiUrl && !strictIsolation) env.PAPERCLIP_API_URL = validatedApiUrl;

  // Scope the overlay to this child process. Read the current bundle on every
  // invocation; never infer its availability from a persisted session ID.
  // Preserve an operator's explicit overlay before Paperclip's instructions.
  env.HERMES_EPHEMERAL_SYSTEM_PROMPT = joinPromptSections([
    env.HERMES_EPHEMERAL_SYSTEM_PROMPT,
    agentInstructions,
    renderTemplate(HERMES_SYSTEM_PROMPT_TEMPLATE, {
      agent: ctx.agent,
    }),
  ]);

  if (ctx.runId) env.PAPERCLIP_RUN_ID = ctx.runId;

  // PAPERCLIP_API_KEY is never accepted from config — the harness-minted run
  // token is the only source of Paperclip API identity.
  delete env.PAPERCLIP_API_KEY;
  // Wake context travels in the prompt; drop both inherited and configured copies.
  delete env.PAPERCLIP_WAKE_PAYLOAD_JSON;
  if ((ctx as any).authToken) env.PAPERCLIP_API_KEY = (ctx as any).authToken;

  // BUG FIX: Read task context from ctx.context (wake context), not ctx.config (adapter config)
  const ctxContext = (ctx as any).context || {};
  const envTaskId = cfgString(ctxContext.taskId) || cfgString(ctxContext.issueId) || cfgString(ctx.config?.taskId);
  if (envTaskId) env.PAPERCLIP_TASK_ID = envTaskId;
  const envWakeReason = cfgString(ctxContext.wakeReason) || cfgString(ctx.config?.wakeReason);
  if (envWakeReason) env.PAPERCLIP_WAKE_REASON = envWakeReason;
  const envCommentId = cfgString(ctxContext.commentId) || cfgString(ctxContext.wakeCommentId) || cfgString(ctx.config?.commentId);
  if (envCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = envCommentId;

  // ── Resolve working directory ──────────────────────────────────────────
  const workspace = ctx.context?.paperclipWorkspace;
  const workspaceCwd = workspace && typeof workspace === "object"
    ? cfgString((workspace as Record<string, unknown>).cwd)
    : undefined;
  const cwd =
    cfgString(config.cwd) || workspaceCwd || cfgString(ctx.config?.workspaceDir) || ".";
  try {
    await ensureAbsoluteDirectory(cwd);
  } catch {
    // Non-fatal
  }

  // ── Log start ──────────────────────────────────────────────────────────
  await ctx.onLog(
    "stdout",
    `[hermes] Starting Hermes Agent (model=${model}, provider=${resolvedProvider} [${resolvedFrom}], timeout=${timeoutSec}s${maxTurns ? `, max_turns=${maxTurns}` : ""})\n`,
  );
  if (canResumeSession && prevSessionId) {
    await ctx.onLog(
      "stdout",
      `[hermes] Resuming session: ${prevSessionId}\n`,
    );
  }

  // ── Execute ────────────────────────────────────────────────────────────
  // Hermes writes non-error noise to stderr (MCP init, INFO logs, etc).
  // Paperclip renders all stderr as red/error in the UI.
  // Wrap onLog to reclassify benign stderr lines as stdout.
  const wrappedOnLog = async (stream: "stdout" | "stderr", chunk: string) => {
    if (stream === "stderr") {
      const trimmed = chunk.trimEnd();
      // Benign patterns that should NOT appear as errors:
      // - Structured log lines: [timestamp] INFO/DEBUG/WARN: ...
      // - MCP server registration messages
      // - Python import/site noise
      const isBenign = /^\[?\d{4}[-/]\d{2}[-/]\d{2}T/.test(trimmed) || // structured timestamps
        /^[A-Z]+:\s+(INFO|DEBUG|WARN|WARNING)\b/.test(trimmed) || // log levels
        /Successfully registered all tools/.test(trimmed) ||
        /MCP [Ss]erver/.test(trimmed) ||
        /tool registered successfully/.test(trimmed) ||
        /Application initialized/.test(trimmed);
      if (isBenign) {
        return ctx.onLog("stdout", chunk);
      }
    }
    return ctx.onLog(stream, chunk);
  };

  const result = await runChildProcess(ctx.runId, hermesCmd, args, {
    cwd,
    env,
    inheritEnv: !strictIsolation,
    timeoutSec,
    graceSec,
    onLog: wrappedOnLog,
    onSpawn: ctx.onSpawn,
  });

  // ── Parse output ───────────────────────────────────────────────────────
  const parsed = parseHermesOutput(result.stdout || "", result.stderr || "");

  await ctx.onLog(
    "stdout",
    `[hermes] Exit code: ${result.exitCode ?? "null"}, timed out: ${result.timedOut}\n`,
  );
  if (parsed.sessionId) {
    await ctx.onLog("stdout", `[hermes] Session: ${parsed.sessionId}\n`);
  }

  // ── Usage from Hermes' own session record (best effort) ─────────────────
  // Hermes prints no token counts or cost in a chat run, so without this Paperclip budgets never move.
  // The export runs after the chat process, outside the run's timeout, with its own fixed 180 s limit.
  // It cannot be switched off: usage reporting is what lets per-agent budgets trip.
  let sessionUsage: HermesSessionUsage | null = null;
  let usageUnavailable: UsageUnavailableReason | null = null;
  if (parsed.sessionId) {
    const outcome = await readHermesSessionUsage({
      command: hermesCmd,
      argsPrefix: strictIsolation ? ["--profile", strictIsolation.profile] : [],
      env,
      inheritEnv: !strictIsolation,
      cwd,
      runId: ctx.runId,
      sessionId: parsed.sessionId,
      timeoutSec: 180,
    });
    if (outcome.status === "ok") sessionUsage = outcome.usage;
    else usageUnavailable = outcome.reason;
  } else {
    usageUnavailable = "no_session_id";
  }
  // The session record is authoritative: the model that actually answered, the billing provider, the
  // tokens, and a cost only when Hermes could price the model. A resumed session is cumulative, so
  // report this run's share against the baseline kept in the session parameters. Numbers scraped from
  // the chat output are never used for usage or cost: an unknown measurement stays unknown.
  let runUsage: ReturnType<typeof computeRunUsage> | null = null;
  if (sessionUsage) {
    runUsage = computeRunUsage(
      sessionUsage,
      readUsageBaseline(ctx.runtime?.sessionParams),
      canResumeSession ? prevSessionId ?? null : null,
    );
    usageUnavailable = runUsage.unknownReason;
  }
  if (usageUnavailable) {
    // Unknown is not zero: no usage or cost is reported, and the result says so for any budget check.
    await ctx.onLog("stdout", `[hermes] Usage unavailable: ${USAGE_UNAVAILABLE_TEXT[usageUnavailable]}\n`);
  }

  // ── Build result ───────────────────────────────────────────────────────
  const executionResult: AdapterExecutionResult = {
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    provider: resolvedProvider,
    model,
  };

  if (parsed.errorMessage) {
    executionResult.errorMessage = parsed.errorMessage;
  } else if (!result.timedOut && typeof result.exitCode === "number" && result.exitCode !== 0) {
    executionResult.errorMessage = `Hermes exited with code ${result.exitCode}`;
  }

  if (sessionUsage) {
    if (runUsage?.usage) {
      executionResult.usage = runUsage.usage;
      executionResult.usageBasis = runUsage.usageBasis;
    }
    if (runUsage?.costUsd != null) {
      executionResult.costUsd = runUsage.costUsd;
      executionResult.billingType = "metered_api";
    }
    if (sessionUsage.model) executionResult.model = sessionUsage.model;
    if (sessionUsage.provider) executionResult.biller = sessionUsage.provider;
  }

  // Summary from agent response
  if (parsed.response) {
    executionResult.summary = parsed.response.slice(0, 2000);
  }

  // Set resultJson so Paperclip can persist run metadata (used for UI display + auto-comments)
  executionResult.resultJson = {
    result: parsed.response || "",
    session_id: parsed.sessionId || null,
    usage: runUsage?.usage ?? null,
    cost_usd: runUsage?.costUsd ?? null,
    cost_status: sessionUsage?.costStatus ?? null,
    served_model: sessionUsage?.model ?? null,
    // "unknown" means the run may have spent tokens that were not measured; it is never a zero.
    usage_status: usageUnavailable ? "unknown" : "reported",
    usage_unavailable_reason: usageUnavailable,
  };

  // Store session ID for next run
  if (persistSession && parsed.sessionId) {
    // After a failed read, keep the previous baseline of this same session so the next successful
    // read reports everything since then, including this run's unmeasured share.
    const previousBaseline = readUsageBaseline(ctx.runtime?.sessionParams);
    const carriedBaseline = previousBaseline && previousBaseline.sessionId === parsed.sessionId ? previousBaseline : null;
    const nextBaseline = runUsage?.nextBaseline ?? carriedBaseline;
    executionResult.sessionParams = {
      sessionId: parsed.sessionId,
      ...(nextBaseline ? { usageBaseline: nextBaseline } : {}),
    };
    executionResult.sessionDisplayId = parsed.sessionId.slice(0, 16);
  }

  return executionResult;
}
