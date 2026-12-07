import { and, eq, like, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { companyMemberships, issueTreeHolds, issues, plugins, pluginState } from "@paperclipai/db";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../errors.js";
import { persistActivity } from "./activity-log.js";
import { pluginStateStore } from "./plugin-state-store.js";
import {
  BOARD_IMPORT_NAMESPACE, boardImportDigest, boardImportOrigins, validateBoardImportContext,
  validateBoardImportNode, validateBoardImportSourceUrl, type BoardImportHostContext,
} from "./plugin-imported-issues-contract.js";

/**
 * Releases tasks that a manual GitHub Project board import created to stock repository sync.
 *
 * A board-imported task is fenced off from repository sync by two records: its origin
 * (`plugin:<key>:github-board-manual`, origin id = GitHub issue node id) and its `task:*` journal in the host-owned
 * board-import namespace. Release rewrites the origin to the stock `plugin:<key>:github-issue` with the canonical
 * issue URL as origin id and the default fingerprint that stock-created rows carry, retires the journal (and the task's membership and committed operation records), and keeps
 * a `released:<taskId>` audit record plus an activity entry. Repository sync then adopts the task by URL.
 *
 * Each task is released in its own transaction. Release never changes status, assignment, parent, project or hold:
 * it moves sync ownership only and does not authorize agent execution.
 */
export const BOARD_IMPORT_RELEASE_MAX_TASKS = 100;
const RECORD_SCAN_LIMIT = 1000;
const releaseInputSchema = z.object({
  taskIds: z.array(z.string().uuid()).min(1).max(BOARD_IMPORT_RELEASE_MAX_TASKS)
    .refine(ids => new Set(ids.map(id => id.toLowerCase())).size === ids.length, "Task ids must be unique"),
  dryRun: z.boolean().optional(),
}).strict();
export type BoardImportReleaseInput = z.infer<typeof releaseInputSchema>;

type TaskJournal = { rootId: string; holdId: string; projectId: string; taskId: string; nodeId: string;
  sourceUrl: string; title: string };
type ReleaseRecord = {
  version: 1; taskId: string; githubIssueNodeId: string; sourceUrl: string; releasedAt: string; releasedByUserId: string;
  previousOrigin: { originKind: string; originId: string; originFingerprint: string };
  retired: { journalKey: string; journal: TaskJournal; membershipKeys: string[]; operationKeys: string[] };
};
export type BoardImportReleaseOutcome =
  | { taskId: string; outcome: "released" | "would_release" | "already_released"; sourceUrl: string;
      originKind: string; retiredMemberships: number; retiredOperations: number }
  | { taskId: string; outcome: "refused"; code: string; message: string };

class DryRunRollback extends Error {
  constructor(readonly result: BoardImportReleaseOutcome) { super("Dry-run release rolled back"); }
}

export function parseBoardImportReleaseInput(value: unknown): BoardImportReleaseInput {
  const parsed = releaseInputSchema.safeParse(value);
  if (!parsed.success) throw unprocessable("Release needs 1-100 unique task ids and an optional dryRun flag");
  return parsed.data;
}

export function pluginImportedIssuesReleaseService(db: Db, identity: { pluginId: string; pluginKey: string }) {
  const origins = boardImportOrigins(identity.pluginKey);
  const stockOrigin = `plugin:${identity.pluginKey}:github-issue`;
  const taskKey = (companyId: string, node: string) => boardImportDigest(["github-issue", companyId, node]);
  const scope = (companyId: string) => ({ scopeId: companyId, namespace: BOARD_IMPORT_NAMESPACE });
  const stateRows = (executor: Db, companyId: string, prefix: string, extra = sql`true`) => executor.select()
    .from(pluginState).where(and(
      eq(pluginState.pluginId, identity.pluginId), eq(pluginState.scopeKind, "company"),
      eq(pluginState.scopeId, companyId), eq(pluginState.namespace, BOARD_IMPORT_NAMESPACE),
      like(pluginState.stateKey, `${prefix}%`), extra,
    )).limit(RECORD_SCAN_LIMIT + 1);
  const lock = (executor: Db, key: string) => executor.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const transact = <T>(action: (executor: Db) => Promise<T>) => db.transaction(async tx => {
    const executor = tx as unknown as Db;
    await executor.execute(sql`set local statement_timeout = '10000ms'`);
    await executor.execute(sql`set local lock_timeout = '5000ms'`);
    return action(executor);
  });

  /** Admin-only: an active company owner or admin, acting through the installed board-import plugin. */
  async function authorize(executor: Db, context: BoardImportHostContext) {
    const userId = validateBoardImportContext(context, true)!;
    const plugin = await executor.select().from(plugins).where(eq(plugins.id, identity.pluginId)).for("share")
      .then(rows => rows[0] ?? null);
    if (!plugin || plugin.pluginKey !== identity.pluginKey || !["installed", "ready"].includes(plugin.status)) {
      throw forbidden("Installed board import plugin required");
    }
    const membership = await executor.select().from(companyMemberships).where(and(
      eq(companyMemberships.companyId, context.companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId), eq(companyMemberships.status, "active"),
    )).for("share").then(rows => rows[0] ?? null);
    if (!membership || !["owner", "admin"].includes(membership.membershipRole ?? "")) {
      throw forbidden("Releasing board-imported tasks requires an active company owner or admin");
    }
    return userId;
  }
  async function journalCounts(executor: Db, companyId: string) {
    const [native] = await executor.select({ count: sql<number>`count(*)::int` }).from(issues).where(and(
      eq(issues.companyId, companyId), eq(issues.originKind, origins.task)));
    const [journals] = await executor.select({ count: sql<number>`count(*)::int` }).from(pluginState).where(and(
      eq(pluginState.pluginId, identity.pluginId), eq(pluginState.scopeKind, "company"),
      eq(pluginState.scopeId, companyId), eq(pluginState.namespace, BOARD_IMPORT_NAMESPACE),
      like(pluginState.stateKey, "task:%")));
    return { native: native.count, journals: journals.count };
  }
  async function alreadyReleased(executor: Db, companyId: string, issue: typeof issues.$inferSelect) {
    const record = await pluginStateStore(executor).get(identity.pluginId, "company", `released:${issue.id}`,
      scope(companyId)) as ReleaseRecord | null;
    if (!record || record.taskId !== issue.id || typeof issue.originId !== "string" || issue.originId !== record.sourceUrl) {
      throw conflict("Task already has a stock GitHub origin that this host did not release; preserved",
        { code: "not_board_imported" });
    }
    return { taskId: issue.id, outcome: "already_released" as const, sourceUrl: record.sourceUrl,
      originKind: issue.originKind, retiredMemberships: 0, retiredOperations: 0 };
  }

  async function releaseInside(executor: Db, context: BoardImportHostContext, taskId: string, dryRun: boolean) {
    const userId = await authorize(executor, context);
    const companyId = context.companyId;
    const byId = () => executor.select().from(issues).where(and(eq(issues.id, taskId), eq(issues.companyId, companyId)));
    const first = await byId().then(rows => rows[0] ?? null);
    if (!first) throw notFound("Task not found in this company");
    if (first.originKind === stockOrigin) return alreadyReleased(executor, companyId, first);
    if (first.originKind !== origins.task || typeof first.originId !== "string") {
      throw conflict("Only manual board-import tasks can be released to repository sync", { code: "not_board_imported" });
    }
    const node = validateBoardImportNode(first.originId);
    const journalKey = `task:${taskKey(companyId, node)}`;
    const journal = await pluginStateStore(executor).get(identity.pluginId, "company", journalKey, scope(companyId)) as
      TaskJournal | null;
    if (!journal || typeof journal !== "object") throw conflict("Board-import journal missing; inspect before release",
      { code: "journal_missing" });
    validateBoardImportSourceUrl(journal.sourceUrl);
    // Same lock order as the importer's commit (source, then task), then the row lock.
    await lock(executor, `board-import:source:${companyId}:${journal.sourceUrl.toLowerCase()}`);
    await lock(executor, `board-import:task:${companyId}:${node}`);
    const issue = await byId().for("update").then(rows => rows[0] ?? null);
    if (!issue || issue.originKind !== origins.task || issue.originId !== node || journal.taskId !== issue.id
      || journal.nodeId !== node || issue.originFingerprint !== journal.sourceUrl) {
      throw conflict("Board-import task identity changed; preserved", { code: "task_identity_drift" });
    }
    if (issue.checkoutRunId || issue.executionRunId) {
      throw conflict("Task has an active run; release it after the run ends", { code: "task_run_active" });
    }
    const ownHold = await executor.select({ id: issueTreeHolds.id }).from(issueTreeHolds).where(and(
      eq(issueTreeHolds.companyId, companyId), eq(issueTreeHolds.rootIssueId, issue.id), eq(issueTreeHolds.status, "active"),
    )).limit(1);
    if (ownHold.length) throw conflict("Task has its own active hold; release that hold first", { code: "task_hold_active" });
    const operations = await stateRows(executor, companyId, "operation:",
      sql`${pluginState.valueJson}->'intent'->>'githubIssueNodeId' = ${node}`);
    const memberships = await stateRows(executor, companyId, "membership:",
      sql`${pluginState.valueJson}->>'taskId' = ${issue.id}`);
    if (operations.length > RECORD_SCAN_LIMIT || memberships.length > RECORD_SCAN_LIMIT) {
      throw conflict("Too many board-import records for one task; inspect before release", { code: "records_unbounded" });
    }
    if (operations.some(row => (row.valueJson as { state?: unknown } | null)?.state !== "committed")) {
      throw conflict("A board import operation for this task is still in progress", { code: "import_operation_active" });
    }
    const duplicate = await executor.select({ id: issues.id }).from(issues).where(and(
      eq(issues.companyId, companyId), ne(issues.id, issue.id),
      sql`lower(${issues.originId}) = ${journal.sourceUrl.toLowerCase()}`,
    )).limit(1);
    if (duplicate.length) {
      throw conflict("Another task already tracks this GitHub issue; resolve it first", { code: "stock_task_exists" });
    }

    const before = await journalCounts(executor, companyId);
    await executor.update(issues).set({ originKind: stockOrigin, originId: journal.sourceUrl, originFingerprint: "default",
      updatedAt: new Date() }).where(eq(issues.id, issue.id));
    const store = pluginStateStore(executor);
    for (const key of [journalKey, ...memberships.map(row => row.stateKey), ...operations.map(row => row.stateKey)]) {
      await store.delete(identity.pluginId, "company", key, scope(companyId));
    }
    const record: ReleaseRecord = { version: 1, taskId: issue.id, githubIssueNodeId: node, sourceUrl: journal.sourceUrl,
      releasedAt: new Date().toISOString(), releasedByUserId: userId,
      previousOrigin: { originKind: issue.originKind, originId: node, originFingerprint: issue.originFingerprint },
      retired: { journalKey, journal, membershipKeys: memberships.map(row => row.stateKey).sort(),
        operationKeys: operations.map(row => row.stateKey).sort() } };
    await store.set(identity.pluginId, { scopeKind: "company", scopeId: companyId, namespace: BOARD_IMPORT_NAMESPACE,
      stateKey: `released:${issue.id}`, value: record });
    // getExcludedSources requires native rows and journals to match: both must drop by exactly one.
    const after = await journalCounts(executor, companyId);
    if (after.native !== before.native - 1 || after.journals !== before.journals - 1) {
      throw conflict("Board-import exclusion evidence would become inconsistent; nothing released",
        { code: "exclusion_inconsistent" });
    }
    await persistActivity(executor, { companyId, actorType: "user", actorId: userId,
      action: "plugin.board_import.task_released", entityType: "issue", entityId: issue.id,
      details: { pluginId: identity.pluginId, sourceUrl: journal.sourceUrl, previousOriginKind: issue.originKind,
        originKind: stockOrigin, retiredMemberships: memberships.length, retiredOperations: operations.length } });
    const result: BoardImportReleaseOutcome = { taskId: issue.id, outcome: dryRun ? "would_release" : "released",
      sourceUrl: journal.sourceUrl, originKind: stockOrigin, retiredMemberships: memberships.length,
      retiredOperations: operations.length };
    if (dryRun) throw new DryRunRollback(result);
    return result;
  }

  async function releaseOne(context: BoardImportHostContext, taskId: string, dryRun: boolean): Promise<BoardImportReleaseOutcome> {
    try {
      return await transact(executor => releaseInside(executor, context, taskId, dryRun));
    } catch (error) {
      if (error instanceof DryRunRollback) return error.result;
      // Authorization failures stop the whole request; per-task refusals are reported and the next task proceeds.
      if (error instanceof HttpError && error.status !== 403) {
        const code = (error.details as { code?: unknown } | undefined)?.code;
        return { taskId, outcome: "refused", code: typeof code === "string" ? code : `http_${error.status}`,
          message: error.message };
      }
      throw error;
    }
  }

  return {
    /** Native HTTP composition only. Never expose this to plugin worker RPC. */
    release: async (context: BoardImportHostContext, value: unknown) => {
      const input = parseBoardImportReleaseInput(value);
      const results: BoardImportReleaseOutcome[] = [];
      for (const taskId of input.taskIds) results.push(await releaseOne(context, taskId, input.dryRun === true));
      const count = (outcome: string) => results.filter(row => row.outcome === outcome).length;
      return { companyId: context.companyId, dryRun: input.dryRun === true, results,
        summary: { released: count("released"), wouldRelease: count("would_release"),
          alreadyReleased: count("already_released"), refused: count("refused") } };
    },
  };
}
