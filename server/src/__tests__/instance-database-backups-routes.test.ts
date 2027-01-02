import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import ts from "typescript-compiler-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDatabaseBackup, type RunDatabaseBackupOptions, type RunDatabaseBackupResult } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import {
  instanceDatabaseBackupRoutes,
  type InstanceDatabaseBackupRunResult,
  type InstanceDatabaseBackupService,
  type InstanceDatabaseBackupTrigger,
} from "../routes/instance-database-backups.js";
import { conflict } from "../errors.js";
import { createDatabaseBackupOwner } from "../services/database-backup-owner.js";

// Upstream sync 2026-12-24: the backup runner and its busy flag moved out of index.ts into
// services/database-backup-owner.ts, so these tests run that real owner. index.ts keeps only
// the bindings, which are read from its source below.
vi.mock("@paperclipai/db", async importOriginal => ({
  ...await importOriginal<typeof import("@paperclipai/db")>(),
  runDatabaseBackup: vi.fn(),
}));

const serverSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const adminActor = { type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true };

function findNodes<T extends ts.Node>(source: ts.Node, predicate: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function parseServerSource(source: string) {
  return ts.createSourceFile("index.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
}

function getServerBindings(source: string) {
  const parsed = parseServerSource(source);
  const servers = parsed.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "startServerWithDatabaseTeardown");
  expect(servers).toHaveLength(1);
  const body = servers[0].body!;
  expect(body).toBeDefined();
  const variables = body.statements.filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations]);
  const named = (name: string) => variables.filter((node) => ts.isIdentifier(node.name) && node.name.text === name);
  // One owner, created once: every caller below shares its busy flag and its policy.
  expect(named("runServerDatabaseBackup")).toHaveLength(1);
  const owner = named("runServerDatabaseBackup")[0].initializer;
  expect(owner && ts.isCallExpression(owner) && ts.isIdentifier(owner.expression)
    && owner.expression.text === "createDatabaseBackupOwner").toBe(true);
  expect(findNodes(parsed, (node): node is ts.CallExpression => ts.isCallExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === "createDatabaseBackupOwner")).toHaveLength(1);
  // index.ts must not run a backup around the owner.
  expect(findNodes(parsed, (node): node is ts.CallExpression => ts.isCallExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === "runDatabaseBackup")).toHaveLength(0);
  expect(named("app")).toHaveLength(1);
  const app = named("app")[0].initializer;
  expect(app && ts.isAwaitExpression(app) && ts.isCallExpression(app.expression)
    && ts.isIdentifier(app.expression.expression) && app.expression.expression.text === "createApp").toBe(true);
  const options = (app as ts.AwaitExpression).expression as ts.CallExpression;
  const services = findNodes(options.arguments[1], (node): node is ts.PropertyAssignment =>
    ts.isPropertyAssignment(node) && node.parent === options.arguments[1]
    && node.name.getText(parsed) === "databaseBackupService");
  expect(services).toHaveLength(1);
  const manual = findNodes(services[0].initializer, (node): node is ts.PropertyAssignment =>
    ts.isPropertyAssignment(node) && node.parent === services[0].initializer
    && node.name.getText(parsed) === "runManualBackup");
  expect(manual).toHaveLength(1);
  expect(ts.isArrowFunction(manual[0].initializer)).toBe(true);
  return { parsed, body, manual: manual[0].initializer.getText(parsed) };
}

// Runs the real backup owner behind the manual adapter arrow taken from index.ts, without
// booting the server. The database dump itself is the only fake.
// Compiler API: https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API
function projectBackupCaller(source = serverSource) {
  const retention = { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 };
  const connectionString = "postgresql://synthetic.invalid/example";
  const result: RunDatabaseBackupResult = {
    backupFile: "synthetic/paperclip-final.sql.gz", sizeBytes: 1234, prunedCount: 0,
  };
  const dump = vi.mocked(runDatabaseBackup);
  dump.mockReset().mockResolvedValue(result);
  const getRetention = vi.fn().mockResolvedValue(retention);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const run = createDatabaseBackupOwner({ connectionString, backupDir: "synthetic", getRetention, logger });
  const compiled = ts.transpileModule(
    `const project = (runServerDatabaseBackup, conflict) => ({ runManualBackup: ${getServerBindings(source).manual} });`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }, reportDiagnostics: true },
  );
  expect(compiled.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error)).toEqual([]);
  const service = new Function("run", "conflict", `"use strict";\n${compiled.outputText}\nreturn project(run, conflict);`)(
    run, conflict) as InstanceDatabaseBackupService;
  return { run: run as (trigger: InstanceDatabaseBackupTrigger) => Promise<InstanceDatabaseBackupRunResult | null>,
    service, runDatabaseBackup: dump, getRetention, logger, connectionString, result, retention };
}

/** The dump options without `verifyBeforePrune`, which is set only around a pre-sleep checkpoint. */
function dumpOptions(options: RunDatabaseBackupOptions | undefined) {
  expect(options?.verifyBeforePrune).toBeUndefined();
  const { verifyBeforePrune: _verifyBeforePrune, ...rest } = options ?? ({} as RunDatabaseBackupOptions);
  return rest;
}

function assertRetentionPolicy(caller: ReturnType<typeof projectBackupCaller>) {
  expect(caller.runDatabaseBackup).toHaveBeenCalledTimes(1);
  expect(dumpOptions(caller.runDatabaseBackup.mock.calls[0]?.[0])).toEqual({
    connectionString: caller.connectionString, backupDir: "synthetic",
    retention: caller.retention, filenamePrefix: "paperclip",
  });
}

function createApp(actor: Record<string, unknown>, service: InstanceDatabaseBackupService) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as typeof req.actor;
    next();
  });
  app.use("/api", instanceDatabaseBackupRoutes(service));
  app.use(errorHandler);
  return app;
}

function createBackupService(overrides: Partial<InstanceDatabaseBackupService> = {}): InstanceDatabaseBackupService {
  return {
    runManualBackup: vi.fn().mockResolvedValue({
      trigger: "manual",
      backupFile: "/tmp/paperclip-20260416.sql.gz",
      sizeBytes: 1234,
      prunedCount: 2,
      backupDir: "/tmp",
      retention: {
        dailyDays: 7,
        weeklyWeeks: 4,
        monthlyMonths: 1,
      },
      startedAt: "2026-04-16T20:00:00.000Z",
      finishedAt: "2026-04-16T20:00:01.000Z",
      durationMs: 1000,
    }),
    ...overrides,
  };
}

describe("instance database backup routes", () => {
  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", undefined);
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", undefined);
  });
  afterEach(() => vi.unstubAllEnvs());
  it("runs a manual backup for an instance admin and returns the server result", async () => {
    const service = createBackupService();
    const app = createApp(
      {
        type: "board",
        userId: "admin-1",
        source: "session",
        isInstanceAdmin: true,
      },
      service,
    );

    const res = await request(app).post("/api/instance/database-backups").send({});

    expect(res.status).toBe(201);
    expect(service.runManualBackup).toHaveBeenCalledTimes(1);
    expect(res.body).toEqual({
      trigger: "manual",
      backupFile: "/tmp/paperclip-20260416.sql.gz",
      sizeBytes: 1234,
      prunedCount: 2,
      backupDir: "/tmp",
      retention: {
        dailyDays: 7,
        weeklyWeeks: 4,
        monthlyMonths: 1,
      },
      startedAt: "2026-04-16T20:00:00.000Z",
      finishedAt: "2026-04-16T20:00:01.000Z",
      durationMs: 1000,
    });
  });

  it("allows local implicit board access", async () => {
    const service = createBackupService();
    const app = createApp(
      {
        type: "board",
        userId: "local-board",
        source: "local_implicit",
        isInstanceAdmin: false,
      },
      service,
    );

    await request(app).post("/api/instance/database-backups").send({}).expect(201);

    expect(service.runManualBackup).toHaveBeenCalledTimes(1);
  });

  it("rejects non-admin board users", async () => {
    const service = createBackupService();
    const app = createApp(
      {
        type: "board",
        userId: "user-1",
        source: "session",
        isInstanceAdmin: false,
        companyIds: ["company-1"],
      },
      service,
    );

    await request(app).post("/api/instance/database-backups").send({}).expect(403);

    expect(service.runManualBackup).not.toHaveBeenCalled();
  });

  it("rejects agent callers", async () => {
    const service = createBackupService();
    const app = createApp(
      {
        type: "agent",
        agentId: "agent-1",
        companyId: "company-1",
        source: "agent_key",
      },
      service,
    );

    await request(app).post("/api/instance/database-backups").send({}).expect(403);

    expect(service.runManualBackup).not.toHaveBeenCalled();
  });

  it("returns conflict when another server backup is already running", async () => {
    const service = createBackupService({
      runManualBackup: vi.fn().mockRejectedValue(conflict("Database backup already in progress")),
    });
    const app = createApp(
      {
        type: "board",
        userId: "admin-1",
        source: "session",
        isInstanceAdmin: true,
      },
      service,
    );

    const res = await request(app).post("/api/instance/database-backups").send({});

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "Database backup already in progress" });
  });

  describe("cloud-managed floor", () => {
    beforeEach(() => {
      vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test-server-token");
    });

    it("floors the manual trigger off for every instance admin on a cloud-managed instance", async () => {
      const service = createBackupService();
      const app = createApp(
        {
          type: "board",
          userId: "admin-1",
          source: "session",
          isInstanceAdmin: true,
        },
        service,
      );

      const res = await request(app).post("/api/instance/database-backups").send({});

      expect(res.status).toBe(403);
      expect(res.body.details).toMatchObject({ code: "database_backups_platform_managed" });
      expect(service.runManualBackup).not.toHaveBeenCalled();
    });

    it("floors the manual trigger off for a computed cloud_tenant owner-admin", async () => {
      const service = createBackupService();
      const app = createApp(
        {
          type: "board",
          userId: "owner-1",
          source: "cloud_tenant",
          isInstanceAdmin: true,
          companyIds: ["company-1"],
        },
        service,
      );

      await request(app).post("/api/instance/database-backups").send({}).expect(403);

      expect(service.runManualBackup).not.toHaveBeenCalled();
    });
  });

  it("rejects anonymous actors without invoking the backup", async () => {
    const caller = projectBackupCaller();
    await request(createApp({ type: "none" }, caller.service))
      .post("/api/instance/database-backups").send({}).expect(403);
    expect(caller.runDatabaseBackup).not.toHaveBeenCalled();
  });

  it("floors off a managed-config-only instance without invoking the backup", async () => {
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", "{}");
    const caller = projectBackupCaller();
    const res = await request(createApp(adminActor, caller.service))
      .post("/api/instance/database-backups").send({});
    expect(res.status).toBe(403);
    expect(res.body.details).toEqual({ code: "database_backups_platform_managed" });
    expect(caller.runDatabaseBackup).not.toHaveBeenCalled();
  });
});

describe("server database backup owner behind its callers", () => {
  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", undefined);
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("runs the retention-driven backup from the real manual adapter, ignoring request overrides", async () => {
    const caller = projectBackupCaller();
    const res = await request(createApp(adminActor, caller.service))
      .post("/api/instance/database-backups")
      .send({ backupEngine: "javascript", backupDir: "untrusted-override" });
    expect(res.status).toBe(201);
    assertRetentionPolicy(caller);
    expect(res.body).toMatchObject({ ...caller.result, trigger: "manual", retention: caller.retention });
    expect(res.body.startedAt).toEqual(expect.any(String));
    expect(res.body.finishedAt).toEqual(expect.any(String));
    expect(res.body.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("binds the scheduled backup work to the same owner without starting it", () => {
    const { parsed, body } = getServerBindings(serverSource);
    const enabled = findNodes(body, (node): node is ts.IfStatement =>
      ts.isIfStatement(node) && node.expression.getText(parsed) === "config.databaseBackupEnabled");
    expect(enabled).toHaveLength(1);
    const registrations = findNodes(enabled[0].thenStatement, (node): node is ts.CallExpression =>
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "registerDatabaseBackupWork");
    expect(registrations).toHaveLength(1);
    const scheduled = findNodes(registrations[0].arguments[1], (node): node is ts.CallExpression =>
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "runServerDatabaseBackup");
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].arguments).toHaveLength(1);
    expect(scheduled[0].arguments[0].getText(parsed)).toBe('"scheduled"');
  });

  it("uses the same retention for scheduled runs and propagates the result fields", async () => {
    const caller = projectBackupCaller();
    const result = await caller.run("scheduled");
    assertRetentionPolicy(caller);
    expect(result).toMatchObject({ ...caller.result, trigger: "scheduled", retention: caller.retention });
  });

  it("shares the real busy flag between manual and scheduled callers, releasing it after completion", async () => {
    const caller = projectBackupCaller();
    let resolvePending!: (result: RunDatabaseBackupResult) => void;
    const pending = {
      promise: new Promise<RunDatabaseBackupResult>((resolve) => { resolvePending = resolve; }),
      resolve: (result: RunDatabaseBackupResult) => resolvePending(result),
    };
    caller.runDatabaseBackup.mockReturnValueOnce(pending.promise);
    const first = caller.service.runManualBackup();
    await vi.waitFor(() => expect(caller.runDatabaseBackup).toHaveBeenCalledTimes(1));
    await expect(caller.run("scheduled")).resolves.toBeNull();
    await request(createApp(adminActor, caller.service))
      .post("/api/instance/database-backups").send({}).expect(409);
    expect(caller.runDatabaseBackup).toHaveBeenCalledTimes(1);
    expect(caller.logger.info).toHaveBeenCalledTimes(1);
    pending.resolve(caller.result);
    await expect(first).resolves.toMatchObject({ trigger: "manual" });
    await expect(caller.run("scheduled")).resolves.toMatchObject({ trigger: "scheduled" });
    expect(caller.runDatabaseBackup).toHaveBeenCalledTimes(2);
  });

  it.each(["settings", "native"] as const)("releases the busy flag after %s failure and redacts the HTTP response", async (phase) => {
    const caller = projectBackupCaller();
    const failure = new Error("synthetic-private-credential-sentinel");
    if (phase === "settings") caller.getRetention.mockRejectedValueOnce(failure);
    else caller.runDatabaseBackup.mockRejectedValueOnce(failure);
    const res = await request(createApp(adminActor, caller.service))
      .post("/api/instance/database-backups").send({});
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error" });
    // Error-context logging is outside this response-redaction assertion.
    expect(caller.logger.error).toHaveBeenCalledTimes(1);
    await expect(caller.run("scheduled")).resolves.toMatchObject({ trigger: "scheduled" });
  });

  it("rejects a server source that runs a backup around the owner or creates a second one", () => {
    const anchor = "  const pluginWorkerManager = createPluginWorkerManager();\n";
    expect(serverSource.split(anchor)).toHaveLength(2);
    expect(() => getServerBindings(serverSource.replace(anchor,
      `${anchor}  void runDatabaseBackup({ connectionString: "", backupDir: "", retention: {} as never });\n`))).toThrow();
    expect(() => getServerBindings(serverSource.replace(anchor,
      `${anchor}  const second = createDatabaseBackupOwner({} as never);\n`))).toThrow();
  });
});
