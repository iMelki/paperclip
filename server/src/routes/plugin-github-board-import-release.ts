import type { Request, Router } from "express";
import type { Db } from "@paperclipai/db";
import { z } from "zod";
import { forbidden, notFound, unprocessable } from "../errors.js";
import { assertBoard, assertCompanyAccess, getActorInfo, hasCompanyAccess } from "./authz.js";
import { GITHUB_PROJECT_IMPORTER_KEY } from "../services/plugin-github-project-board.js";
import { pluginImportedIssuesReleaseService } from "../services/plugin-imported-issues-release.js";

const pathSchema = z.object({ pluginId: z.string().uuid(), companyId: z.string().uuid() }).strict();

function trustedAdminScope(req: Request) {
  assertBoard(req);
  const actor = getActorInfo(req);
  const boundCredential = (req.actor.source === "session" && typeof req.actor.sessionId === "string" && Boolean(req.actor.sessionId.trim()))
    || (req.actor.source === "board_key" && typeof req.actor.keyId === "string" && Boolean(req.actor.keyId.trim()));
  if (!boundCredential || actor.actorType !== "user" || typeof req.actor.userId !== "string" || !req.actor.userId.trim()
    || req.actor.userId !== req.actor.userId.trim() || req.actor.userId.length > 256 || actor.actorId !== req.actor.userId) {
    throw forbidden("A real authenticated user is required to release board-imported tasks");
  }
  const parsed = pathSchema.safeParse(req.params);
  if (!parsed.success) throw unprocessable("Invalid plugin or company id");
  const scope = parsed.data;
  // Same 404 for a missing company and a company this caller cannot access.
  if (!hasCompanyAccess(req, scope.companyId)) throw notFound("Company not found");
  assertCompanyAccess(req, scope.companyId);
  const membership = req.actor.memberships?.find(row => row.companyId === scope.companyId);
  if (!membership || membership.status !== "active" || !["owner", "admin"].includes(membership.membershipRole ?? "")) {
    throw forbidden("Releasing board-imported tasks requires an active company owner or admin");
  }
  if (req.query && Object.keys(req.query).length) throw unprocessable("Release does not accept query parameters");
  // The id checked above is the one the service authorizes and audits.
  return { scope, context: { companyId: scope.companyId, actor: { type: "user" as const, userId: req.actor.userId } } };
}

/**
 * Admin-only release of manual board-import tasks to stock repository sync.
 * Native HTTP composition only. Never add this operation to plugin worker RPC.
 * Body: `{ taskIds: string[] (1-100), dryRun?: boolean }`. Each task is released in its own transaction.
 */
export function registerGitHubBoardImportReleaseRoutes(router: Router, db: Db) {
  router.post("/plugins/:pluginId/companies/:companyId/github-board/release-tasks", async (req, res) => {
    const { scope, context } = trustedAdminScope(req);
    const service = pluginImportedIssuesReleaseService(db, { pluginId: scope.pluginId, pluginKey: GITHUB_PROJECT_IMPORTER_KEY });
    const result = await service.release(context, req.body);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
}
