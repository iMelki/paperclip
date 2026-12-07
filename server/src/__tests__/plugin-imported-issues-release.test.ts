import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, companies, companyMemberships, createDb, heartbeatRuns, issues, plugins, pluginState, projects,
} from "@paperclipai/db";
import {
  BOARD_IMPORT_NAMESPACE, boardImportDigest, boardImportOrigins, type BoardImportHostContext, type BoardImportIntent,
} from "../services/plugin-imported-issues-contract.js";
import { pluginImportedIssuesService } from "../services/plugin-imported-issues.js";
import { parseBoardImportReleaseInput, pluginImportedIssuesReleaseService } from "../services/plugin-imported-issues-release.js";
import { issueService } from "../services/issues.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { BOARD_IMPORT_FIXTURE_SETUP_TIMEOUT_MS, startBoardImportFixtureDatabase } from "./helpers/board-import-fixture-db.js";

function intent(companyId: string, projectId: string, n: number, boardItemId = `PVTI_fixture_item_${n}`): BoardImportIntent {
  const githubIssueNodeId = `I_fixture_node_${n}`;
  const task = { companyId, projectId, githubIssueNodeId, title: `Import fixture ${n}`,
    sourceUrl: `https://github.com/example/fixture/issues/${n}`, status: "backlog" as const,
    assigneeAgentId: null, assigneeUserId: null, noDispatch: true as const };
  const boardId = "PVT_fixture_board_12";
  const data = { companyId, projectId, taskKey: boardImportDigest(["github-issue", companyId, githubIssueNodeId]),
    membershipKey: boardImportDigest(["github-board-item", companyId, boardId, boardItemId]),
    boardId, boardItemId, githubIssueNodeId, boardUrl: "https://github.com/users/example/projects/12",
    sourceUpdatedAt: "2026-10-12T19:00:00Z", task, fields: [{ name: "Status", value: "Ready" }] };
  const intentHash = boardImportDigest(["board-import-v1", data]);
  return { ...data, intentHash, operationId: intentHash };
}

describe("release of manual board-import tasks to repository sync", () => {
  let db!: ReturnType<typeof createDb>;
  let fixture: Awaited<ReturnType<typeof startBoardImportFixtureDatabase>> | null = null;
  beforeAll(async () => {
    fixture = await startBoardImportFixtureDatabase();
    db = createDb(fixture.connectionString);
  }, BOARD_IMPORT_FIXTURE_SETUP_TIMEOUT_MS);
  afterAll(async () => { await fixture?.cleanup(); }, 45_000);

  async function seed(count = 2) {
    const companyId = randomUUID(), projectId = randomUUID(), pluginId = randomUUID();
    const pluginKey = `paperclip.fixture-${pluginId}`;
    const context: BoardImportHostContext = { companyId, actor: { type: "user", userId: `fixture-user-${companyId}` } };
    await db.insert(companies).values({ id: companyId, name: "Synthetic release company",
      issuePrefix: `R${companyId.replaceAll("-", "").slice(0, 8).toUpperCase()}` });
    await db.insert(projects).values({ id: projectId, companyId, name: "Synthetic project", status: "planned" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: context.actor.userId!,
      status: "active", membershipRole: "admin" });
    await db.insert(plugins).values({ id: pluginId, pluginKey, packageName: "@paperclipai/fixture", version: "0.0.0",
      status: "ready", manifestJson: { id: pluginKey, apiVersion: 1, version: "0.0.0", displayName: "Synthetic fixture",
        description: "Disposable native release fixture", author: "Paperclip", categories: ["automation"],
        capabilities: [], entrypoints: { worker: "./worker.js" } } });
    const identity = { pluginId, pluginKey };
    const importer = pluginImportedIssuesService(db, identity);
    const release = pluginImportedIssuesReleaseService(db, identity);
    const tasks: Array<{ id: string; input: BoardImportIntent }> = [];
    for (let n = 1; n <= count; n++) {
      const input = intent(companyId, projectId, n);
      await importer.begin(context, { intent: input });
      await importer.commit(context, { intent: input });
      const receipt = (await importer.readReceipt(context, { operationId: input.operationId }))!;
      tasks.push({ id: receipt.task.id, input });
    }
    const system: BoardImportHostContext = { companyId, actor: { type: "system" } };
    return { companyId, projectId, pluginId, pluginKey, context, system, importer, release, tasks };
  }
  const state = (companyId: string) => db.select().from(pluginState).where(and(
    eq(pluginState.scopeId, companyId), eq(pluginState.namespace, BOARD_IMPORT_NAMESPACE)));
  const task = (id: string) => db.select().from(issues).where(eq(issues.id, id)).then(rows => rows[0]);
  const fence = (setup: Awaited<ReturnType<typeof seed>>, url: string) =>
    setup.importer.withStockCreationFence(setup.companyId, url, async () => "created");

  it("releases one task to the stock origin, retires its journal and keeps an audit record", async () => {
    const setup = await seed();
    const [released, held] = setup.tasks;
    const result = await setup.release.release(setup.context, { taskIds: [released.id] });
    expect(result.summary).toEqual({ released: 1, wouldRelease: 0, alreadyReleased: 0, refused: 0 });
    expect(result.results[0]).toMatchObject({ outcome: "released", retiredMemberships: 1, retiredOperations: 1 });

    const row = await task(released.id);
    expect(row.originKind).toBe(`plugin:${setup.pluginKey}:github-issue`);
    expect(row.originId).toBe(released.input.task.sourceUrl);
    expect(row.originFingerprint).toBe("default");
    expect(row.status).toBe("backlog");
    const keys = (await state(setup.companyId)).map(entry => entry.stateKey);
    expect(keys).not.toContain(`task:${released.input.taskKey}`);
    expect(keys).not.toContain(`operation:${released.input.operationId}`);
    expect(keys).not.toContain(`membership:${released.input.membershipKey}`);
    expect(keys).toContain(`task:${held.input.taskKey}`);
    const record = (await state(setup.companyId)).find(entry => entry.stateKey === `released:${released.id}`)!.valueJson as
      Record<string, any>;
    expect(record.sourceUrl).toBe(released.input.task.sourceUrl);
    expect(record.previousOrigin.originKind).toBe(boardImportOrigins(setup.pluginKey).task);
    expect(record.retired.journal.taskId).toBe(released.id);
    // Retired records are archived with their values, so they can be restored by hand.
    expect(record.retired.memberships).toEqual([{ key: `membership:${released.input.membershipKey}`,
      value: expect.objectContaining({ taskId: released.id, boardItemId: released.input.boardItemId }) }]);
    expect(record.retired.operations).toEqual([{ key: `operation:${released.input.operationId}`,
      value: expect.objectContaining({ state: "committed", operationId: released.input.operationId }) }]);
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, setup.companyId),
      eq(activityLog.action, "plugin.board_import.task_released")));
    expect(audit.map(entry => entry.entityId)).toEqual([released.id]);

    // getExcludedSources stays consistent (rows and journals match) and no longer excludes the released URL.
    expect(await setup.importer.getExcludedSources(setup.system))
      .toEqual({ companyId: setup.companyId, sourceUrls: [held.input.task.sourceUrl] });
    // The fence lets repository sync reach the released URL...
    await expect(fence(setup, released.input.task.sourceUrl)).resolves.toBe("created");
  });

  it("negative proof: the fence still blocks tasks that were not released", async () => {
    const setup = await seed();
    const [released, held] = setup.tasks;
    await setup.release.release(setup.context, { taskIds: [released.id] });
    await expect(fence(setup, held.input.task.sourceUrl)).rejects.toMatchObject({
      status: 409, details: { code: "manual_board_import_excluded" } });
    expect((await task(held.id)).originKind).toBe(boardImportOrigins(setup.pluginKey).task);
  });

  it("is idempotent: a second release changes nothing and reports already_released", async () => {
    const setup = await seed(1);
    const [only] = setup.tasks;
    await setup.release.release(setup.context, { taskIds: [only.id] });
    const before = await task(only.id);
    const again = await setup.release.release(setup.context, { taskIds: [only.id] });
    expect(again.results[0]).toMatchObject({ outcome: "already_released", sourceUrl: only.input.task.sourceUrl });
    expect(await task(only.id)).toEqual(before);
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, setup.companyId),
      eq(activityLog.action, "plugin.board_import.task_released")));
    expect(audit).toHaveLength(1);
  });

  it("dry run reports what would happen and writes nothing", async () => {
    const setup = await seed(1);
    const [only] = setup.tasks;
    const activities = () => db.select().from(activityLog).where(eq(activityLog.companyId, setup.companyId));
    const before = { row: await task(only.id), state: await state(setup.companyId), activity: await activities() };
    const result = await setup.release.release(setup.context, { taskIds: [only.id], dryRun: true });
    expect(result.results[0]).toMatchObject({ outcome: "would_release" });
    expect(await task(only.id)).toEqual(before.row);
    expect(await state(setup.companyId)).toEqual(before.state);
    expect(await activities()).toEqual(before.activity);
    await expect(fence(setup, only.input.task.sourceUrl)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a task with an in-progress import operation", async () => {
    const setup = await seed(1);
    const [only] = setup.tasks;
    const pending = intent(setup.companyId, setup.projectId, 1, "PVTI_other_item");
    expect(await setup.importer.begin(setup.context, { intent: pending })).toBe(true);
    const result = await setup.release.release(setup.context, { taskIds: [only.id] });
    expect(result.results[0]).toMatchObject({ outcome: "refused", code: "import_operation_active" });
    expect((await task(only.id)).originKind).toBe(boardImportOrigins(setup.pluginKey).task);
  });

  it("refuses a task with its own active hold", async () => {
    const setup = await seed(1);
    const [only] = setup.tasks;
    await issueTreeControlService(db).createHold(setup.companyId, only.id, { mode: "pause", reason: "Synthetic own hold",
      releasePolicy: { strategy: "manual" }, actor: { actorType: "user", actorId: setup.context.actor.userId!,
        userId: setup.context.actor.userId } });
    const result = await setup.release.release(setup.context, { taskIds: [only.id] });
    expect(result.results[0]).toMatchObject({ outcome: "refused", code: "task_hold_active" });
  });

  it("refuses when another task already tracks the same GitHub issue", async () => {
    const setup = await seed(1);
    const [only] = setup.tasks;
    await issueService(db).create(setup.companyId, { id: randomUUID(), projectId: setup.projectId, title: "Stock copy",
      status: "backlog", originKind: `plugin:${setup.pluginKey}:github-issue`, originId: only.input.task.sourceUrl,
      allowDuplicate: true, skipExecutionWorkspaceInheritance: true });
    const result = await setup.release.release(setup.context, { taskIds: [only.id] });
    expect(result.results[0]).toMatchObject({ outcome: "refused", code: "stock_task_exists" });
  });

  it("refuses the quarantine parent and tasks from another company, and reports each task separately", async () => {
    const setup = await seed(1), foreign = await seed(1);
    const [only] = setup.tasks;
    const parentId = (await task(only.id)).parentId!;
    const result = await setup.release.release(setup.context, { taskIds: [parentId, foreign.tasks[0].id, only.id] });
    expect(result.results.map(row => row.outcome)).toEqual(["refused", "refused", "released"]);
    expect(result.results[0]).toMatchObject({ code: "not_board_imported" });
    expect(result.results[1]).toMatchObject({ code: "http_404" });
    expect((await task(foreign.tasks[0].id)).originKind).toBe(boardImportOrigins(foreign.pluginKey).task);
  });

  it("is admin-only: members, viewers, agents and the system actor are refused", async () => {
    const setup = await seed(1);
    const [only] = setup.tasks;
    for (const role of ["member", "operator", "viewer"]) {
      await db.update(companyMemberships).set({ membershipRole: role }).where(and(
        eq(companyMemberships.companyId, setup.companyId), eq(companyMemberships.principalId, setup.context.actor.userId!)));
      await expect(setup.release.release(setup.context, { taskIds: [only.id] })).rejects.toMatchObject({ status: 403 });
    }
    await expect(setup.release.release(setup.system, { taskIds: [only.id] })).rejects.toMatchObject({ status: 403 });
    await expect(setup.release.release({ companyId: setup.companyId, actor: { type: "agent" } }, { taskIds: [only.id] }))
      .rejects.toMatchObject({ status: 403 });
    expect((await task(only.id)).originKind).toBe(boardImportOrigins(setup.pluginKey).task);
  });

  it("releases two tasks of one company concurrently without a spurious refusal", async () => {
    const setup = await seed(2);
    const [a, b] = await Promise.all(setup.tasks.map(item => setup.release.release(setup.context, { taskIds: [item.id] })));
    expect([a.results[0].outcome, b.results[0].outcome]).toEqual(["released", "released"]);
    expect(await setup.importer.getExcludedSources(setup.system)).toEqual({ companyId: setup.companyId, sourceUrls: [] });
  });

  it("reports a concurrent duplicate release of the same task as already_released, never as drift", async () => {
    const setup = await seed(1);
    const [only] = setup.tasks;
    const runs = await Promise.all([1, 2, 3].map(() => setup.release.release(setup.context, { taskIds: [only.id] })));
    expect(runs.map(run => run.results[0].outcome).sort()).toEqual(["already_released", "already_released", "released"]);
  });

  it("refuses a task with an active run", async () => {
    const setup = await seed(1);
    const [only] = setup.tasks;
    const agentId = randomUUID(), runId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId: setup.companyId, name: "Synthetic agent", role: "engineer",
      status: "running", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(heartbeatRuns).values({ id: runId, companyId: setup.companyId, agentId, invocationSource: "assignment",
      status: "running", contextSnapshot: {} });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, only.id));
    const result = await setup.release.release(setup.context, { taskIds: [only.id] });
    expect(result.results[0]).toMatchObject({ outcome: "refused", code: "task_run_active" });
  });

  it("refuses identity drift and a missing journal, and changes nothing", async () => {
    const setup = await seed(2);
    const [drifted, orphan] = setup.tasks;
    await db.update(issues).set({ originFingerprint: "https://github.com/example/fixture/issues/999" })
      .where(eq(issues.id, drifted.id));
    await db.delete(pluginState).where(and(eq(pluginState.scopeId, setup.companyId),
      eq(pluginState.stateKey, `task:${orphan.input.taskKey}`)));
    const result = await setup.release.release(setup.context, { taskIds: [drifted.id, orphan.id] });
    expect(result.results).toMatchObject([{ outcome: "refused", code: "task_identity_drift" },
      { outcome: "refused", code: "journal_missing" }]);
    for (const item of [drifted, orphan]) expect((await task(item.id)).originKind).toBe(boardImportOrigins(setup.pluginKey).task);
  });

  it("requires the installed board-import plugin", async () => {
    const setup = await seed(1);
    await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, setup.pluginId));
    await expect(setup.release.release(setup.context, { taskIds: [setup.tasks[0].id] })).rejects.toMatchObject({ status: 403 });
  });

  it("normalizes task id case in its results", async () => {
    const setup = await seed(1);
    const result = await setup.release.release(setup.context, { taskIds: [setup.tasks[0].id.toUpperCase()] });
    expect(result.results[0]).toMatchObject({ taskId: setup.tasks[0].id, outcome: "released" });
  });
});

describe("release input", () => {
  it.each([{}, { taskIds: [] }, { taskIds: ["not-a-uuid"] }, { taskIds: [randomUUID()], extra: true },
    { taskIds: Array.from({ length: 101 }, () => randomUUID()) }, (() => { const id = randomUUID(); return { taskIds: [id, id] }; })(),
    (() => { const id = randomUUID(); return { taskIds: [id, id.toUpperCase()] }; })()])(
    "rejects malformed or unbounded input (%#)", value => {
      expect(() => parseBoardImportReleaseInput(value)).toThrow();
    });
});
