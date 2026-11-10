import { isDeepStrictEqual } from "node:util";
import { and, eq, like, or, sql } from "drizzle-orm";
import { plugins, pluginJobs, pluginState, type Db } from "@paperclipai/db";
import { z } from "zod";
import { forbidden, conflict } from "../errors.js";
import { GITHUB_PROJECT_BINDING_NAMESPACE, GITHUB_PROJECT_IMPORTER_KEY } from "./plugin-github-project-board.js";
import { durableScheduleGrantKey, GITHUB_PROJECT_BOARD_JOB_KEY, legacyScheduleGrantMarker,
  scheduleGrantDeadline, scheduleGrantSchema, type GitHubProjectScheduleGrant } from "./github-project-schedule-grant-contract.js";

export const NATIVE_BOARD_MAX_PROJECTS = 20;
export const NATIVE_BOARD_MAX_GRANT_ROWS = 1000;
export const isNativeGitHubBoardJobKey = (jobKey: string) => jobKey === GITHUB_PROJECT_BOARD_JOB_KEY;
export interface NativeBoardJobTarget { companyId: string; projectId: string; jobId: string }
type GrantRow = Pick<typeof pluginState.$inferSelect, "scopeId" | "stateKey" | "valueJson">;

/** Native grant metadata is the only target source. Plugin configs/mappings are never consulted. */
export function selectNativeBoardJobTargets(rows: readonly GrantRow[], pluginId: string, jobId: string,
  companyId?: string, now = Date.now()): NativeBoardJobTarget[] {
  if (rows.length > NATIVE_BOARD_MAX_GRANT_ROWS) throw conflict("Native board grant scan exceeds its bounded limit");
  const selected = new Map<string, NativeBoardJobTarget>();
  const pairs = new Map<string, { marker?: GitHubProjectScheduleGrant; durable?: GitHubProjectScheduleGrant }>();
  for (const row of rows) {
    const parsed = scheduleGrantSchema.safeParse(row.valueJson);
    if (!parsed.success || parsed.data.pluginId !== pluginId || row.scopeId !== parsed.data.companyId
      || ![`schedule-grant:${parsed.data.projectId}`, durableScheduleGrantKey(parsed.data.projectId)].includes(row.stateKey)) {
      throw conflict("Native board grant metadata scope is invalid");
    }
    const key = `${parsed.data.companyId}:${parsed.data.projectId}`;
    const pair = pairs.get(key) ?? {};
    if (row.stateKey === durableScheduleGrantKey(parsed.data.projectId)) {
      if (pair.durable) throw conflict("Duplicate durable board grant");
      pair.durable = parsed.data;
    } else {
      if (pair.marker || parsed.data.version !== 1) throw conflict("Invalid legacy board grant marker");
      pair.marker = parsed.data;
    }
    pairs.set(key, pair);
  }
  for (const pair of pairs.values()) {
    if (!pair.marker || (pair.durable && !isDeepStrictEqual(pair.marker, legacyScheduleGrantMarker(pair.durable)))) {
      throw conflict("Durable schedule grant and legacy marker differ");
    }
    const grant = pair.durable ?? pair.marker;
    if (grant.jobId !== jobId || !grant.enabled || grant.revokedAt !== null || scheduleGrantDeadline(grant) <= now) continue;
    if (companyId !== undefined && grant.companyId !== companyId) continue;
    selected.set(`${grant.companyId}:${grant.projectId}`, { companyId: grant.companyId, projectId: grant.projectId, jobId });
  }
  if (selected.size > NATIVE_BOARD_MAX_PROJECTS) throw conflict("Native board job exceeds its bounded project limit");
  return [...selected.values()].sort((a, b) => a.companyId.localeCompare(b.companyId) || a.projectId.localeCompare(b.projectId));
}

export async function readNativeBoardJobTargets(db: Db, pluginId: string, jobId?: string, companyId?: string) {
  if (!z.string().uuid().safeParse(pluginId).success || jobId !== undefined && !z.string().uuid().safeParse(jobId).success
    || companyId !== undefined && !z.string().uuid().safeParse(companyId).success) throw forbidden("Exact native board scope required");
  return db.transaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '10000ms'`);
    await tx.execute(sql`set local lock_timeout = '5000ms'`);
    const [plugin] = await tx.select().from(plugins).where(eq(plugins.id, pluginId)).for("share").limit(1);
    const [job] = await tx.select().from(pluginJobs).where(and(eq(pluginJobs.pluginId, pluginId),
      eq(pluginJobs.jobKey, GITHUB_PROJECT_BOARD_JOB_KEY))).for("share").limit(1);
    if (!plugin || plugin.pluginKey !== GITHUB_PROJECT_IMPORTER_KEY || plugin.status !== "ready"
      || !job || job.status !== "active" || jobId !== undefined && job.id !== jobId) {
      throw forbidden("Ready native GitHub plugin and exact active board job required");
    }
    const conditions = [eq(pluginState.pluginId, pluginId), eq(pluginState.scopeKind, "company"),
      eq(pluginState.namespace, GITHUB_PROJECT_BINDING_NAMESPACE),
      or(like(pluginState.stateKey, "schedule-grant:%"), like(pluginState.stateKey, "durable-schedule-grant:%"))!];
    if (companyId !== undefined) conditions.push(eq(pluginState.scopeId, companyId));
    const rows = await tx.select({ scopeId: pluginState.scopeId, stateKey: pluginState.stateKey, valueJson: pluginState.valueJson })
      .from(pluginState).where(and(...conditions)).limit(NATIVE_BOARD_MAX_GRANT_ROWS + 1);
    return { job, targets: selectNativeBoardJobTargets(rows, pluginId, job.id, companyId) };
  });
}
