import { ADAPTER_DEFAULT_TIMEOUT_SEC, resolveAdapterTimeoutSec } from "@paperclipai/adapter-utils/adapter-timeout";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterExecutionContext, AdapterExecutionResult } from "../types.js";
import {
  asString,
  asNumber,
  asStringArray,
  parseObject,
  buildPaperclipEnv,
  applyPaperclipWorkspaceEnv,
  buildRuntimeToolsEnv,
  isForbiddenConfigEnvKey,
  isPaperclipRuntimeEnvKey,
  buildInvocationEnvForLogs,
  ensurePathInEnv,
  resolveCommandForLogs,
  runChildProcess,
} from "../utils.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function assignIfPresent(env: Record<string, string>, key: string, value: unknown) {
  const normalized = readNonEmptyString(value);
  if (normalized) env[key] = normalized;
}

export function buildProcessExecutionContextEnv(
  ctx: Pick<AdapterExecutionContext, "runId" | "agent" | "context">,
): Record<string, string> {
  const issue = parseObject(ctx.context.paperclipIssue);
  const workspace = parseObject(ctx.context.paperclipWorkspace);
  const environment = parseObject(ctx.context.paperclipEnvironment);
  const issueId =
    readNonEmptyString(issue.id) ??
    readNonEmptyString(ctx.context.issueId) ??
    readNonEmptyString(ctx.context.taskId);
  const projectId =
    readNonEmptyString(ctx.context.projectId) ??
    readNonEmptyString(workspace.projectId);
  const executionWorkspaceId = readNonEmptyString(ctx.context.executionWorkspaceId);

  const env: Record<string, string> = {
    ...buildPaperclipEnv(ctx.agent),
    PAPERCLIP_RUN_ID: ctx.runId,
  };
  assignIfPresent(env, "PAPERCLIP_TASK_ID", issueId);
  assignIfPresent(env, "PAPERCLIP_ISSUE_ID", issueId);
  assignIfPresent(env, "PAPERCLIP_ISSUE_IDENTIFIER", issue.identifier);
  assignIfPresent(env, "PAPERCLIP_ISSUE_WORK_MODE", issue.workMode);
  assignIfPresent(env, "PAPERCLIP_PROJECT_ID", projectId);
  assignIfPresent(env, "PAPERCLIP_EXECUTION_WORKSPACE_ID", executionWorkspaceId);
  assignIfPresent(env, "PAPERCLIP_PROJECT_WORKSPACE_ID", workspace.workspaceId);
  assignIfPresent(env, "PAPERCLIP_ENVIRONMENT_ID", environment.id);
  assignIfPresent(env, "PAPERCLIP_ENVIRONMENT_DRIVER", environment.driver);

  applyPaperclipWorkspaceEnv(env, {
    workspaceCwd: readNonEmptyString(workspace.cwd),
    workspaceSource: readNonEmptyString(workspace.source),
    workspaceStrategy: readNonEmptyString(workspace.strategy),
    workspaceId: readNonEmptyString(workspace.workspaceId),
    workspaceRepoUrl: readNonEmptyString(workspace.repoUrl),
    workspaceRepoRef: readNonEmptyString(workspace.repoRef),
    workspaceBranch: readNonEmptyString(workspace.branchName),
    workspaceWorktreePath: readNonEmptyString(workspace.worktreePath),
    agentHome: readNonEmptyString(workspace.agentHome),
  });

  const workspaceHints = Array.isArray(ctx.context.paperclipWorkspaces)
    ? ctx.context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> =>
          typeof value === "object" && value !== null,
      )
    : [];
  if (workspaceHints.length > 0) {
    env.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(workspaceHints);
  }

  env.PAPERCLIP_VALIDATOR_CONTEXT_JSON = JSON.stringify({
    schemaVersion: "paperclip.process-context.v1",
    runId: ctx.runId,
    companyId: ctx.agent.companyId,
    agentId: ctx.agent.id,
    issue: issueId
      ? {
          id: issueId,
          identifier: readNonEmptyString(issue.identifier),
          workMode: readNonEmptyString(issue.workMode),
        }
      : null,
    projectId,
    executionWorkspace: {
      id: executionWorkspaceId,
      projectWorkspaceId: readNonEmptyString(workspace.workspaceId),
      cwd: readNonEmptyString(workspace.cwd),
      source: readNonEmptyString(workspace.source),
      strategy: readNonEmptyString(workspace.strategy),
      repoUrl: readNonEmptyString(workspace.repoUrl),
      repoRef: readNonEmptyString(workspace.repoRef),
      branchName: readNonEmptyString(workspace.branchName),
      worktreePath: readNonEmptyString(workspace.worktreePath),
    },
    environment: {
      id: readNonEmptyString(environment.id),
      driver: readNonEmptyString(environment.driver),
      leaseId: readNonEmptyString(environment.leaseId),
    },
  });

  return env;
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  let spawned = false;
  try {
    return await executeProcess({ ...ctx, onSpawn: async (meta) => {
      // Set this before metadata persistence: a failed callback cannot prove
      // that the already-created process did no billable work.
      spawned = true;
      await ctx.onSpawn?.(meta);
    } });
  } catch (error) {
    if (spawned) throw error;
    return { exitCode: 1, signal: null, timedOut: false,
      errorMessage: error instanceof Error ? error.message : String(error),
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    };
  }
}

async function executeProcess(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, config, onLog, onMeta, authToken } = ctx;
  const command = asString(config.command, "");
  if (!command) throw new Error("Process adapter missing command");

  const args = asStringArray(config.args);
  const workspace = parseObject(ctx.context.paperclipWorkspace);
  const cwd = asString(workspace.cwd, "") || asString(config.cwd, process.cwd());
  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {
    // Fork: the run's managed issue/workspace context (PAPERCLIP_ISSUE_ID, workspace
    // hints, ...) is runtime env that config cannot override.
    ...buildProcessExecutionContextEnv(ctx),
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
  };
  for (const [k, v] of Object.entries(envConfig)) {
    if (typeof v !== "string") continue;
    // Runtime PAPERCLIP_* always wins over config, and PAPERCLIP_API_KEY is
    // never accepted from config — the harness-minted run token is the only
    // source. Other PAPERCLIP_* keys Paperclip did not assign flow through.
    if (isForbiddenConfigEnvKey(k)) continue;
    if (isPaperclipRuntimeEnvKey(k) && k in env) continue;
    env[k] = v;
  }
  if (authToken) env.PAPERCLIP_API_KEY = authToken;
  // runtimeEnv is only used to resolve the command path and log HOME below;
  // the child env is built inside runChildProcess from
  // sanitizeInheritedPaperclipEnv(process.env) + env, so a PAPERCLIP_API_KEY
  // on the server process never reaches the child.
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  const resolvedCommand = await resolveCommandForLogs(command, cwd, runtimeEnv);
  const loggedEnv = buildInvocationEnvForLogs(env, {
    runtimeEnv,
    includeRuntimeKeys: ["HOME"],
    resolvedCommand,
  });

  const timeoutSec = resolveAdapterTimeoutSec({
    configured: config.timeoutSec,
    adapterDefaultSec: ADAPTER_DEFAULT_TIMEOUT_SEC.process,
  }).timeoutSec;
  const graceSec = asNumber(config.graceSec, 15);

  if (onMeta) {
    await onMeta({
      adapterType: "process",
      command: resolvedCommand,
      cwd,
      commandArgs: args,
      env: loggedEnv,
    });
  }

  const instructions = parseObject(ctx.context.connectionInstructions);
  let instructionsDirectory: string | undefined;
  // Override configured/inherited paths even when the connection was removed.
  env.PAPERCLIP_CONNECTION_INSTRUCTIONS_FILE = "";
  let proc: Awaited<ReturnType<typeof runChildProcess>>;
  try {
    if (typeof instructions.text === "string" && instructions.text) {
      instructionsDirectory = await mkdtemp(join(tmpdir(), "paperclip-connection-instructions-"));
      const instructionsFile = join(instructionsDirectory, "instructions.json");
      await writeFile(instructionsFile, JSON.stringify(instructions), { mode: 0o600 });
      env.PAPERCLIP_CONNECTION_INSTRUCTIONS_FILE = instructionsFile;
    }
    proc = await runChildProcess(runId, command, args, {
      cwd, env, timeoutSec, graceSec, onLog, onSpawn: ctx.onSpawn,
    });
  } finally {
    if (instructionsDirectory) await rm(instructionsDirectory, { recursive: true, force: true });
  }

  if (proc.timedOut) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: true,
      errorMessage: `Timed out after ${timeoutSec}s`,
    };
  }

  if ((proc.exitCode ?? 0) !== 0) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: false,
      errorMessage: `Process exited with code ${proc.exitCode ?? -1}`,
      resultJson: {
        stdout: proc.stdout,
        stderr: proc.stderr,
      },
    };
  }

  return {
    exitCode: proc.exitCode,
    signal: proc.signal,
    timedOut: false,
    resultJson: {
      stdout: proc.stdout,
      stderr: proc.stderr,
    },
  };
}
