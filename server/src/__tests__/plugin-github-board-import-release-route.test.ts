import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ identities: [] as unknown[], contexts: [] as unknown[], actorIdOverride: null as string | null }));
vi.mock("../services/plugin-imported-issues-release.js", () => ({
  pluginImportedIssuesReleaseService: (_db: unknown, identity: unknown) => {
    calls.identities.push(identity);
    return { release: async (context: unknown, value: unknown) => { calls.contexts.push(context); return { ok: true, value }; } };
  },
}));
vi.mock("../routes/authz.js", async importOriginal => {
  const original = await importOriginal<typeof import("../routes/authz.js")>();
  return { ...original, getActorInfo: (req: Parameters<typeof original.getActorInfo>[0]) => {
    const info = original.getActorInfo(req);
    return calls.actorIdOverride ? { ...info, actorId: calls.actorIdOverride } : info;
  } };
});
import { errorHandler } from "../middleware/index.js";
import { registerGitHubBoardImportReleaseRoutes } from "../routes/plugin-github-board-import-release.js";

const pluginId = "11111111-1111-4111-8111-111111111111";
const allowedCompanyId = "22222222-2222-4222-8222-222222222222";
const otherCompanyId = "33333333-3333-4333-8333-333333333333";
const routeFor = (companyId: string) => `/api/plugins/${pluginId}/companies/${companyId}/github-board/release-tasks`;
const body = { taskIds: ["44444444-4444-4444-8444-444444444444"] };

function appFor(companyIds: string[], role: string, source: "session" | "board_key" | "local_implicit" = "session") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board", source, sessionId: source === "session" ? "session-1" : undefined,
      keyId: source === "board_key" ? "key-1" : undefined, userId: "user-1", companyIds,
      memberships: companyIds.map(companyId => ({ companyId, status: "active" as const, membershipRole: role })),
    } as never;
    next();
  });
  const router = express.Router();
  // The service is mocked: refusals must happen before it is called.
  registerGitHubBoardImportReleaseRoutes(router, {} as never);
  app.use("/api", router);
  app.use(errorHandler);
  return app;
}

describe("native board-import release route", () => {
  beforeEach(() => { calls.identities.length = 0; calls.contexts.length = 0; calls.actorIdOverride = null; });

  it.each(["session", "board_key"] as const)("passes the checked %s user to the service for an owner", async source => {
    const response = await request(appFor([allowedCompanyId], "owner", source)).post(routeFor(allowedCompanyId)).send(body);
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(calls.identities).toEqual([{ pluginId, pluginKey: "paperclip-github-plugin" }]);
    expect(calls.contexts).toEqual([{ companyId: allowedCompanyId, actor: { type: "user", userId: "user-1" } }]);
  });

  it("refuses when the acting id differs from the checked user id, before the service runs", async () => {
    calls.actorIdOverride = "someone-else";
    const response = await request(appFor([allowedCompanyId], "admin")).post(routeFor(allowedCompanyId)).send(body);
    expect(response.status).toBe(403);
    expect(calls.contexts).toEqual([]);
  });

  it("rejects an invalid path id", async () => {
    const response = await request(appFor([allowedCompanyId], "owner")).post(routeFor("not-a-uuid")).send(body);
    expect([404, 422]).toContain(response.status);
    expect(calls.contexts).toEqual([]);
  });

  it("returns 404, not 403, when the caller cannot access the company", async () => {
    const response = await request(appFor([allowedCompanyId], "owner")).post(routeFor(otherCompanyId)).send(body);
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "Company not found" });
  });

  it.each(["member", "operator"])("returns 403 for a %s of an accessible company", async role => {
    const response = await request(appFor([allowedCompanyId], role)).post(routeFor(allowedCompanyId)).send(body);
    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Releasing board-imported tasks requires an active company owner or admin");
  });

  it("returns 403 for a viewer (refused by the shared read-only company access check)", async () => {
    const response = await request(appFor([allowedCompanyId], "viewer")).post(routeFor(allowedCompanyId)).send(body);
    expect(response.status).toBe(403);
  });

  it("requires a bound user credential", async () => {
    const response = await request(appFor([allowedCompanyId], "owner", "local_implicit")).post(routeFor(allowedCompanyId)).send(body);
    expect(response.status).toBe(403);
  });

  it("rejects query parameters before any database work", async () => {
    const response = await request(appFor([allowedCompanyId], "owner")).post(`${routeFor(allowedCompanyId)}?dryRun=true`).send(body);
    expect(response.status).toBe(422);
  });
});
