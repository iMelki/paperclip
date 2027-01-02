import { randomUUID } from "node:crypto";
import { issues } from "@paperclipai/db";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  enrichWorkProductMetadataWithDiff,
  refreshPullRequestWorkProductMetadata,
  workProductDiffSummaryFromEventPayload,
  workProductService,
} from "../services/work-products.ts";

import { eq } from "drizzle-orm";
import { issueWorkProducts, workspaceRuntimeServices } from "@paperclipai/db";
import { describeEmbeddedPostgres, resetCompanyIssueFixtures, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";
function createWorkProductRow(overrides: Partial<Record<string, unknown>> = {}) {
  const now = new Date("2026-03-17T00:00:00.000Z");
  return {
    id: "work-product-1",
    companyId: "company-1",
    projectId: "project-1",
    issueId: "issue-1",
    executionWorkspaceId: null,
    runtimeServiceId: null,
    type: "pull_request",
    provider: "github",
    externalId: null,
    title: "PR 1",
    url: "https://example.com/pr/1",
    status: "open",
    reviewState: "draft",
    isPrimary: true,
    healthStatus: "unknown",
    summary: null,
    metadata: null,
    createdByRunId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function retentionReads(insideTransaction: () => boolean) {
  return vi.fn(async (query: SQL) => {
    const statement = new PgDialect().sqlToQuery(query);
    expect(insideTransaction()).toBe(true);
    expect(statement.params).toContain("company-1");
    expect(statement.params).toContainEqual(["issue-1"]);
    if (statement.sql.includes("affected(id) as")) return [{ issueId: "issue-1", isSeed: true, originKind: null, originId: null }];
    throw new Error(`Unexpected work-product fixture query: ${statement.sql}`);
  });
}

describe("workProductService", () => {
  it("extracts runner totals and enriches work-product metadata", () => {
    const summary = workProductDiffSummaryFromEventPayload({
      schema: "paperclip.workspace.diff.v1",
      totals: { files: 3, additions: 17, deletions: 5 },
    });

    expect(summary).toEqual({ changedFiles: 3, additions: 17, deletions: 5 });
    expect(enrichWorkProductMetadataWithDiff({ repo: "paperclipai/paperclip" }, summary)).toEqual({
      repo: "paperclipai/paperclip",
      changedFiles: 3,
      additions: 17,
      deletions: 5,
    });

    const prpEvent = {
      schema: "paperclip.prp.event.v1",
      payload: { totals: { files: 2, additions: 9, deletions: 4 } },
    };
    expect(workProductDiffSummaryFromEventPayload({ prpEvent })).toEqual({
      changedFiles: 2,
      additions: 9,
      deletions: 4,
    });
    expect(workProductDiffSummaryFromEventPayload(prpEvent)).toEqual({
      changedFiles: 2,
      additions: 9,
      deletions: 4,
    });
  });

  it("refreshes pull-request state without mutating the stored work product", async () => {
    const product = createWorkProductRow({
      companyId: "company-1",
      url: "https://github.com/paperclipai/paperclip/pull/42",
      metadata: {
        repo: "paperclipai/paperclip",
        number: 42,
        additions: 17,
        deletions: 5,
        changedFiles: 3,
        state: "open",
        draft: false,
      },
    }) as any;
    const resolve = vi.fn(async () => ({
      state: "open" as const,
      workProductState: "merged" as const,
      draft: false,
      headRef: "feature/rich-cards",
      headSha: "abc123",
      baseRef: "master",
      additions: 20,
      deletions: 7,
      changedFiles: 4,
    }));

    const [refreshed] = await refreshPullRequestWorkProductMetadata([product], resolve);

    expect(resolve).toHaveBeenCalledWith("company-1", {
      host: "github.com",
      owner: "paperclipai",
      repo: "paperclip",
      number: 42,
    });
    expect(refreshed?.metadata).toMatchObject({
      state: "merged",
      draft: false,
      baseRef: "master",
      headRef: "feature/rich-cards",
      additions: 20,
      deletions: 7,
      changedFiles: 4,
    });
    expect(product.metadata.state).toBe("open");
  });

  it.each([
    { url: "https://github.com/example/private-repo/pull/42" },
    { repository: "example/private-repo", number: 42 },
  ])("refreshes a PR whose identity is stored only in metadata: %j", async (metadata) => {
    const product = createWorkProductRow({ url: null, metadata }) as any;
    const resolve = vi.fn(async () => ({ state: "merged" as const, workProductState: "merged" as const, headRef: null, headSha: null }));
    const [refreshed] = await refreshPullRequestWorkProductMetadata([product], resolve);
    expect(resolve).toHaveBeenCalledWith("company-1", {
      host: "github.com", owner: "example", repo: "private-repo", number: 42,
    });
    expect(refreshed.metadata).toMatchObject({ state: "merged" });
    expect(product.metadata).toEqual(metadata);
  });

  it("skips GitHub refresh when a pull-request work product is already merged", async () => {
    const product = createWorkProductRow({
      companyId: "company-1",
      url: "https://github.com/paperclipai/paperclip/pull/42",
      metadata: {
        repo: "paperclipai/paperclip",
        number: 42,
        state: "merged",
        draft: false,
      },
    }) as any;
    const resolve = vi.fn(async () => ({
      state: "merged" as const,
      workProductState: "merged" as const,
      headRef: null,
      headSha: null,
    }));

    const [refreshed] = await refreshPullRequestWorkProductMetadata([product], resolve);
    expect(resolve).not.toHaveBeenCalled();
    expect(refreshed).toBe(product);
  });

  it("retains the saved PR when the provider cannot access it", async () => {
    const product = createWorkProductRow({ url: null, metadata: { url: "https://github.com/example/private-repo/pull/42" } }) as any;
    const resolve = vi.fn(async () => { throw new Error("Not found"); });
    const [refreshed] = await refreshPullRequestWorkProductMetadata([product], resolve);
    expect(refreshed).toBe(product);
  });

  it("resolves GitHub commit stats when runner diff events are unavailable", async () => {
    const resolveCommitDetails = vi.fn(async () => ({ additions: 13, deletions: 2, changedFiles: 3 }));
    const svc = workProductService({} as any, { resolveCommitDetails });

    await expect(svc.resolveCommitDiffSummary("company-1", {
      provider: "github",
      url: "https://github.com/paperclipai/paperclip/commit/9c12ae7b41e5",
      metadata: null,
    })).resolves.toEqual({ additions: 13, deletions: 2, changedFiles: 3 });
    expect(resolveCommitDetails).toHaveBeenCalledWith("company-1", {
      host: "github.com",
      owner: "paperclipai",
      repo: "paperclip",
      sha: "9c12ae7b41e5",
    });
  });

  it("uses a transaction when creating a new primary work product", async () => {
    const updatedWhere = vi.fn(async () => undefined);
    const updateSet = vi.fn(() => ({ where: updatedWhere }));
    const txUpdate = vi.fn(() => ({ set: updateSet }));

    const insertedRow = createWorkProductRow();
    const insertReturning = vi.fn(async () => [insertedRow]);
    const insertValues = vi.fn(() => ({ returning: insertReturning }));
    const txInsert = vi.fn(() => ({ values: insertValues }));

    const ownerWhere = vi.fn(async () => [{ createdByUserId: "user-1", responsibleUserId: null }]);
    const txSelect = vi.fn(() => ({ from: vi.fn(() => ({ where: ownerWhere })) }));

    let transactionOpen = false;
    const tx = {
      execute: retentionReads(() => transactionOpen),
      update: txUpdate,
      insert: txInsert,
      select: txSelect,
      transaction: async (read: (input: unknown) => Promise<unknown>) => read(tx),
    };
    const transaction = vi.fn(async (callback: (input: typeof tx) => Promise<unknown>) => {
      transactionOpen = true;
      try { return await callback(tx); } finally { transactionOpen = false; }
    });

    const svc = workProductService({ transaction } as any);
    const result = await svc.createForIssue("issue-1", "company-1", {
      type: "pull_request",
      provider: "github",
      title: "PR 1",
      status: "open",
      reviewState: "draft",
      isPrimary: true,
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(txUpdate).toHaveBeenCalledTimes(1);
    expect(txInsert).toHaveBeenCalledTimes(1);
    expect(ownerWhere).toHaveBeenCalledTimes(1);
    expect(result?.id).toBe("work-product-1");
  });

  it("keeps the new work product when the telemetry owner read fails", async () => {
    const insertedRow = createWorkProductRow();
    const txInsert = vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn(async () => [insertedRow]) })) }));
    let transactionOpen = false;
    const tx = {
      execute: retentionReads(() => transactionOpen),
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(async () => undefined) })) })),
      insert: txInsert,
      transaction: vi.fn(async () => { throw new Error("owner read failed"); }),
    };
    const transaction = vi.fn(async (callback: (input: typeof tx) => Promise<unknown>) => {
      transactionOpen = true;
      try { return await callback(tx); } finally { transactionOpen = false; }
    });

    const result = await workProductService({ transaction } as any).createForIssue("issue-1", "company-1", {
      type: "pull_request", provider: "github", title: "PR 1", status: "open", reviewState: "draft", isPrimary: false,
    });

    expect(tx.transaction).toHaveBeenCalledTimes(1);
    expect(result?.id).toBe("work-product-1");
  });

  it("uses a transaction when promoting an existing work product to primary", async () => {
    const existingRow = createWorkProductRow({ isPrimary: false });

    const selectFrom = vi.fn((table: unknown) => {
      const rows = table === issues ? [{ id: "issue-1" }] : [existingRow];
      const query = Promise.resolve(rows);
      return Object.assign(query, { where: vi.fn(() => query), orderBy: vi.fn(() => query), for: vi.fn(() => query) });
    });
    const txSelect = vi.fn(() => ({ from: selectFrom }));

    const updateReturning = vi
      .fn()
      .mockResolvedValue([createWorkProductRow({ reviewState: "ready_for_review" })]);
    const updateWhere = vi.fn(() => ({ returning: updateReturning }));
    const updateSet = vi.fn(() => ({ where: updateWhere }));
    const txUpdate = vi.fn(() => ({ set: updateSet }));

    let transactionOpen = false;
    const tx = {
      execute: retentionReads(() => transactionOpen),
      select: txSelect,
      update: txUpdate,
    };
    const transaction = vi.fn(async (callback: (input: typeof tx) => Promise<unknown>) => {
      transactionOpen = true;
      try { return await callback(tx); } finally { transactionOpen = false; }
    });

    const svc = workProductService({ transaction } as any);
    const result = await svc.update("work-product-1", {
      isPrimary: true,
      reviewState: "ready_for_review",
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(txSelect).toHaveBeenCalled();
    expect(txUpdate).toHaveBeenCalledTimes(2);
    expect(result?.reviewState).toBe("ready_for_review");
  });
});

describeEmbeddedPostgres("workProductService runtime service company scope", () => {
  const ctx = useEmbeddedPostgres("work-product-company-scope");

  async function insertRuntimeService(companyId: string, url: string) {
    const id = randomUUID();
    await ctx.db.insert(workspaceRuntimeServices).values({
      id,
      companyId,
      scopeType: "execution_workspace",
      serviceName: "preview",
      status: "running",
      lifecycle: "shared",
      url,
      provider: "local_process",
      healthStatus: "healthy",
    });
    return id;
  }

  it("does not select a runtime service that belongs to another company", async () => {
    const caller = await seedCompanyWithBoardAccess(ctx.db, "Caller");
    const other = await seedCompanyWithBoardAccess(ctx.db, "Other");
    const issueId = randomUUID();
    await ctx.db.insert(issues).values({
      id: issueId,
      companyId: caller.companyId,
      title: "Preview",
      status: "todo",
    });
    const foreignServiceId = await insertRuntimeService(other.companyId, "https://other.example/leaked");
    const ownServiceId = await insertRuntimeService(caller.companyId, "https://caller.example/live");
    await ctx.db.insert(issueWorkProducts).values([
      {
        companyId: caller.companyId,
        issueId,
        runtimeServiceId: foreignServiceId,
        type: "runtime_service",
        provider: "paperclip",
        title: "Foreign preview",
        url: "https://caller.example/kept",
        status: "open",
        healthStatus: "healthy",
      },
      {
        companyId: caller.companyId,
        issueId,
        runtimeServiceId: ownServiceId,
        type: "runtime_service",
        provider: "paperclip",
        title: "Own preview",
        url: "https://caller.example/stale",
        status: "open",
        healthStatus: "unknown",
      },
    ]);

    const listed = await workProductService(ctx.db).listForIssue(issueId);
    const foreign = listed.find((product) => product.runtimeServiceId === foreignServiceId);
    const own = listed.find((product) => product.runtimeServiceId === ownServiceId);

    expect(foreign?.url).toBe("https://caller.example/kept");
    expect(foreign?.healthStatus).toBe("unhealthy");
    expect(JSON.stringify(foreign)).not.toContain("other.example");
    expect(own?.url).toBe("https://caller.example/live");
    expect(own?.healthStatus).toBe("healthy");

    await ctx.db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    await ctx.db.delete(workspaceRuntimeServices).where(eq(workspaceRuntimeServices.companyId, other.companyId));
    await ctx.db.delete(workspaceRuntimeServices).where(eq(workspaceRuntimeServices.companyId, caller.companyId));
    await ctx.db.delete(issues).where(eq(issues.id, issueId));
    await resetCompanyIssueFixtures(ctx.db);
  });

  it("rejects a foreign runtime service on create and update and keeps a same-company id", async () => {
    const caller = await seedCompanyWithBoardAccess(ctx.db, "Caller writes");
    const other = await seedCompanyWithBoardAccess(ctx.db, "Other writes");
    const issueId = randomUUID();
    await ctx.db.insert(issues).values({
      id: issueId,
      companyId: caller.companyId,
      title: "Writes",
      status: "todo",
    });
    const ownServiceId = await insertRuntimeService(caller.companyId, "https://caller.example/own");
    const replacementServiceId = await insertRuntimeService(caller.companyId, "https://caller.example/replacement");
    const foreignServiceId = await insertRuntimeService(other.companyId, "https://other.example/foreign");
    const svc = workProductService(ctx.db);
    const foreignWrite = {
      type: "runtime_service" as const,
      provider: "paperclip",
      title: "Foreign",
      status: "open",
      runtimeServiceId: foreignServiceId,
    };

    await expect(svc.createForIssue(issueId, caller.companyId, foreignWrite)).rejects.toMatchObject({
      status: 422,
      message: "Runtime service was not found in this company",
    });
    expect(await ctx.db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId))).toHaveLength(0);

    const created = await svc.createForIssue(issueId, caller.companyId, {
      ...foreignWrite,
      title: "Own",
      runtimeServiceId: ownServiceId,
    });
    expect(created?.runtimeServiceId).toBe(ownServiceId);

    await expect(svc.update(created!.id, { runtimeServiceId: foreignServiceId })).rejects.toMatchObject({
      status: 422,
      message: "Runtime service was not found in this company",
    });
    const stored = await ctx.db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, created!.id));
    expect(stored[0]?.runtimeServiceId).toBe(ownServiceId);

    const updated = await svc.update(created!.id, { runtimeServiceId: replacementServiceId });
    expect(updated?.runtimeServiceId).toBe(replacementServiceId);

    await ctx.db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    await ctx.db.delete(workspaceRuntimeServices).where(eq(workspaceRuntimeServices.companyId, other.companyId));
    await ctx.db.delete(workspaceRuntimeServices).where(eq(workspaceRuntimeServices.companyId, caller.companyId));
    await ctx.db.delete(issues).where(eq(issues.id, issueId));
    await resetCompanyIssueFixtures(ctx.db);
  });
});
