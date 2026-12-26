import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disableAllRoutinesInConfig } from "../commands/routines.js";
import { ensureWorktreeSeeded, markWorktreeSeedPending } from "../commands/worktree.js";

const mocks = vi.hoisted(() => ({
  configs: new Map<string, unknown>(),
  initialise: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  construct: vi.fn(),
  ready: vi.fn(),
  ensureDatabase: vi.fn(),
  migrate: vi.fn(),
  createDb: vi.fn(),
  backup: vi.fn(),
  nativeRuntime: vi.fn(),
}));

vi.mock("embedded-postgres", () => ({
  default: class {
    constructor(options: unknown) { mocks.construct(options); }
    initialise = mocks.initialise;
    start = mocks.start;
    stop = mocks.stop;
  },
}));

// This regression exercises CLI ownership only. No native executable, process
// probe or network listener is needed to reach either production caller.
vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(() => { throw new Error("Unexpected subprocess in cleanup test"); }),
}));
vi.mock("node:net", () => {
  const createServer = () => ({
    unref() {},
    once() {},
    listen(_port: number, _host: string, callback: () => void) { callback(); },
    close(callback: () => void) { callback(); },
  });
  return { createServer, default: { createServer } };
});
vi.mock("@paperclipai/db", () => ({
  applyPendingMigrations: mocks.migrate,
  createDb: mocks.createDb,
  ensurePostgresDatabase: mocks.ensureDatabase,
  waitForEmbeddedPostgresReady: mocks.ready,
  prepareEmbeddedPostgresNativeRuntime: mocks.nativeRuntime,
  createEmbeddedPostgresLogBuffer: () => ({ append() {}, getRecentLogs: () => [] }),
  formatEmbeddedPostgresError: (error: unknown) => error,
  runDatabaseBackup: mocks.backup,
  runDatabaseRestore: vi.fn(),
  resetPostgresDatabase: vi.fn(),
  formatDatabaseBackupResult: vi.fn(),
  inspectMigrations: vi.fn(),
  agents: {}, assets: {}, companies: {}, documentRevisions: {}, documents: {},
  goals: {}, heartbeatRuns: {}, issueAttachments: {}, issueComments: {},
  issueDocuments: {}, issues: {}, projectWorkspaces: {}, projects: {},
  routines: {}, routineTriggers: {},
}));
vi.mock("../config/store.js", () => ({
  readConfig: (configPath: string) => mocks.configs.get(configPath),
  resolveConfigPath: (configPath: string) => configPath,
  writeConfig: vi.fn(),
}));
vi.mock("../config/env.js", () => ({
  loadPaperclipEnvFile: vi.fn(),
  ensureAgentJwtSecret: vi.fn(),
  mergePaperclipEnvEntries: vi.fn(),
  resolvePaperclipEnvFile: (configPath: string) => configPath,
  readPaperclipEnvEntries: (configPath: string) => ({
    PAPERCLIP_HOME: path.join(path.dirname(configPath), "home"),
    PAPERCLIP_INSTANCE_ID: "cleanup-test",
  }),
}));

type Caller = "routines" | "worktree";
let tempRoot = "";
let sourceConfigPath = "";
let targetConfigPath = "";
let dataDir = "";
const readinessError = new Error("PostgreSQL identity could not be verified");
const databaseError = new Error("database creation refused");

beforeEach(() => {
  vi.resetAllMocks();
  mocks.configs.clear();
  mocks.initialise.mockResolvedValue(undefined);
  mocks.start.mockResolvedValue(undefined);
  mocks.stop.mockResolvedValue(undefined);
  mocks.nativeRuntime.mockResolvedValue(undefined);
  mocks.ensureDatabase.mockRejectedValue(databaseError);
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-cli-cleanup-"));
  sourceConfigPath = path.join(tempRoot, "source", "config.json");
  targetConfigPath = path.join(tempRoot, "target", ".paperclip", "config.json");
  dataDir = path.join(tempRoot, "postgres");
  fs.mkdirSync(dataDir, { recursive: true });
  const config = {
    database: { mode: "embedded-postgres", embeddedPostgresDataDir: dataDir, embeddedPostgresPort: 55432 },
    secrets: { provider: "test" },
  };
  mocks.configs.set(sourceConfigPath, config);
  mocks.configs.set(targetConfigPath, config);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function invoke(caller: Caller): Promise<unknown> {
  if (caller === "routines") {
    return disableAllRoutinesInConfig({ config: sourceConfigPath, companyId: "cleanup-company" });
  }
  markWorktreeSeedPending({ configPath: targetConfigPath, sourceConfigPath });
  return ensureWorktreeSeeded({ config: targetConfigPath });
}

function expectNoDatabaseWork(): void {
  expect(mocks.ensureDatabase).not.toHaveBeenCalled();
  expect(mocks.migrate).not.toHaveBeenCalled();
  expect(mocks.createDb).not.toHaveBeenCalled();
  expect(mocks.backup).not.toHaveBeenCalled();
}

describe.each(["routines", "worktree"] as const)("%s embedded PostgreSQL cleanup", (caller) => {
  it("awaits owned cleanup before propagating readiness failure", async () => {
    mocks.ready.mockRejectedValue(readinessError);
    let finishCleanup!: () => void;
    mocks.stop.mockImplementation(() => new Promise<void>((resolve) => { finishCleanup = resolve; }));
    let settled = false;
    const result = invoke(caller).then(
      () => { settled = true; return null; },
      (error: unknown) => { settled = true; return error; },
    );
    try {
      await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledTimes(1));
      expect(settled).toBe(false);
      expectNoDatabaseWork();
    } finally {
      finishCleanup?.();
    }
    expect(await result).toBe(readinessError);
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.stop).toHaveBeenCalledTimes(1);
  });

  it("preserves readiness failure when owned cleanup also fails", async () => {
    mocks.ready.mockRejectedValue(readinessError);
    mocks.stop.mockRejectedValue(new Error("cleanup refused"));
    await expect(invoke(caller)).rejects.toBe(readinessError);
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    expectNoDatabaseWork();
  });

  it("preserves a reused server and its PID file when readiness fails", async () => {
    const pidFile = path.join(dataDir, "postmaster.pid");
    const lockBytes = Buffer.from([process.pid, dataDir, "1700000000", "55432", ""].join("\n"));
    fs.writeFileSync(pidFile, lockBytes);
    vi.spyOn(process, "kill").mockReturnValue(true);
    mocks.ready.mockRejectedValue(readinessError);
    await expect(invoke(caller)).rejects.toBe(readinessError);
    expect(fs.readFileSync(pidFile)).toEqual(lockBytes);
    expect(mocks.construct).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
    expectNoDatabaseWork();
  });

  it("passes verified identity to database creation and cleans up its owned server", async () => {
    const identity = { dataDirectory: dataDir, port: 55432, postmasterStartTime: "2026-10-19T00:00:00Z" };
    mocks.ready.mockResolvedValue(identity);
    await expect(invoke(caller)).rejects.toBe(databaseError);
    expect(mocks.ensureDatabase).toHaveBeenCalledWith(
      "postgres://paperclip:paperclip@127.0.0.1:55432/postgres", "paperclip", identity,
    );
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    expect(mocks.migrate).not.toHaveBeenCalled();
    expect(mocks.createDb).not.toHaveBeenCalled();
    expect(mocks.backup).not.toHaveBeenCalled();
  });
});
