import { readFileSync } from "node:fs";
import path from "node:path";
import { getPostgresServerIdentity, type PostgresServerIdentity } from "./client.js";

type StartupLockIdentity = {
  pid: number;
  dataDir: string;
  port: number;
};

export type EmbeddedPostgresStartupIdentity = StartupLockIdentity & PostgresServerIdentity;

export type EmbeddedPostgresReadinessOptions = {
  timeoutMs?: number;
  pollIntervalMs?: number;
  previousPid?: number;
  readLockFile?: (filePath: string) => string;
  isProcessRunning?: (pid: number) => boolean;
  getServerIdentity?: (connectionString: string, timeoutMs?: number) => Promise<PostgresServerIdentity | null>;
};

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function parseStartupLock(raw: string): StartupLockIdentity | null {
  const lines = raw.split(/\r?\n/);
  const pid = Number(lines[0]?.trim());
  const dataDir = lines[1]?.trim();
  const port = Number(lines[3]?.trim());
  if (!Number.isSafeInteger(pid) || pid <= 0 || !dataDir || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return { pid, dataDir, port };
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw new Error(`Cannot establish whether PostgreSQL startup pid ${pid} is running`, { cause: error });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type StartupProbeResult =
  | { state: "ready"; identity: EmbeddedPostgresStartupIdentity }
  | { state: "waiting"; reason: string };

type StartupProbeOptions = {
  connectionString: string;
  lockPath: string;
  expectedDataDir: string;
  expectedPort: number;
  previousPid?: number;
  probeTimeoutMs: number;
  readLockFile: (filePath: string) => string;
  checkProcess: (pid: number) => boolean;
  getServerIdentity: (connectionString: string, timeoutMs: number) => Promise<PostgresServerIdentity | null>;
};

async function probeStartupIdentity(options: StartupProbeOptions): Promise<StartupProbeResult> {
  let raw: string;
  try {
    raw = options.readLockFile(options.lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { state: "waiting", reason: "postmaster.pid is not yet present" };
  }
  const identity = parseStartupLock(raw);
  if (!identity) return { state: "waiting", reason: "postmaster.pid is not yet parseable" };
  if (!samePath(identity.dataDir, options.expectedDataDir) || identity.port !== options.expectedPort) {
    throw new Error("Embedded PostgreSQL startup lock identifies a different data directory or port; refusing database access");
  }
  if (identity.pid === options.previousPid) {
    return { state: "waiting", reason: "the previous stale PID is still present" };
  }
  if (!options.checkProcess(identity.pid)) {
    return { state: "waiting", reason: "the startup lock PID is not live yet" };
  }

  let actual: PostgresServerIdentity | null = null;
  try {
    actual = await options.getServerIdentity(options.connectionString, options.probeTimeoutMs);
  } catch {
    // A refused or transient connection is not evidence of server identity.
  }
  if (actual && (!samePath(actual.dataDirectory, options.expectedDataDir) || actual.port !== options.expectedPort)) {
    throw new Error("Embedded PostgreSQL startup port is serving a different data directory; refusing database access");
  }
  if (!actual || !samePath(actual.dataDirectory, options.expectedDataDir) || actual.port !== options.expectedPort) {
    return { state: "waiting", reason: "the PostgreSQL identity query is not ready yet" };
  }

  try {
    if (options.readLockFile(options.lockPath) === raw && options.checkProcess(identity.pid)) {
      return { state: "ready", identity: { ...identity, ...actual } };
    }
  } catch {
    // The next bounded probe re-reads the lock before accepting readiness.
  }
  return { state: "waiting", reason: "postmaster.pid changed during identity verification" };
}

/**
 * Wait until the server started for this data directory has published a live,
 * parseable lock and answers identity queries on the selected port. This gate
 * must pass before any database creation or migration work begins.
 */
export async function waitForEmbeddedPostgresReady(
  connectionString: string,
  lockPath: string,
  expectedDataDir: string,
  expectedPort: number,
  options: EmbeddedPostgresReadinessOptions = {},
): Promise<EmbeddedPostgresStartupIdentity> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 100;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new Error("Embedded PostgreSQL readiness timeout and poll interval must be positive numbers");
  }
  const readLockFile = options.readLockFile ?? ((filePath) => readFileSync(filePath, "utf8"));
  const checkProcess = options.isProcessRunning ?? isProcessRunning;
  const deadline = Date.now() + timeoutMs;
  let lastState = "postmaster.pid is not yet parseable";

  while (Date.now() < deadline) {
    const result = await probeStartupIdentity({
      connectionString,
      lockPath,
      expectedDataDir,
      expectedPort,
      previousPid: options.previousPid,
      readLockFile,
      checkProcess,
      getServerIdentity: options.getServerIdentity ?? getPostgresServerIdentity,
      probeTimeoutMs: Math.max(1, Math.min(1_000, deadline - Date.now())),
    });
    if (result.state === "ready") return result.identity;
    lastState = result.reason;
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
  }

  throw new Error(`Embedded PostgreSQL did not become verifiably ready within ${timeoutMs}ms (${lastState})`);
}
