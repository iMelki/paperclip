import { and, eq, ne, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { toolApplications, toolConnections } from "@paperclipai/db";
import { githubStoredPrivateRepoAccessOptIn } from "@paperclipai/shared/github-oauth";
import { conflict, unprocessable } from "../../errors.js";

export const GITHUB_OAUTH_PROTECTED_CONFIG_KEYS = [
  "githubPrivateRepoAccess",
  "oauth",
  "providerMetadata",
] as const;

export const GITHUB_OAUTH_ACCESS_PATHS = [
  ["githubPrivateRepoAccess"],
  ["oauth", "scopes"],
  ["providerMetadata", "githubOAuth", "grantedScopes"],
];

export const GITHUB_OAUTH_IDENTITY_CONFIG_KEYS = [
  "sourceTemplateKey",
  "methodKey",
  "connectionMethodKey",
] as const;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function gitHubGrantExpectation(connection: typeof toolConnections.$inferSelect) {
  const facts = asRecord(asRecord(connection.config.providerMetadata).githubOAuth);
  const expectedLogin = connection.config.expectedGitHubLogin;
  if (typeof expectedLogin !== "string" || !expectedLogin) {
    throw unprocessable("GitHub account expectation is missing. Reconnect.");
  }
  return {
    expectedLogin,
    expectedAccountId: typeof facts.accountId === "number" ? facts.accountId : undefined,
    privateRepoAccess: githubStoredPrivateRepoAccessOptIn(connection.config),
  };
}

export function gitHubConnectionSnapshot(connection: typeof toolConnections.$inferSelect): SQL[] {
  return [
    sql`date_trunc('milliseconds', ${toolConnections.updatedAt}) = date_trunc('milliseconds', ${connection.updatedAt.toISOString()}::timestamptz)`,
    eq(toolConnections.applicationId, connection.applicationId),
    eq(toolConnections.transport, connection.transport),
    eq(toolConnections.authKind, connection.authKind),
    eq(toolConnections.status, connection.status),
    eq(toolConnections.enabled, connection.enabled),
    eq(toolConnections.ownership, connection.ownership),
    sql`${toolConnections.config} = ${JSON.stringify(connection.config)}::jsonb`,
    sql`${toolConnections.transportConfig} = ${JSON.stringify(connection.transportConfig)}::jsonb`,
    sql`${toolConnections.credentialSecretRefs} = ${JSON.stringify(connection.credentialSecretRefs)}::jsonb`,
    sql`${toolConnections.credentialRefs} = ${JSON.stringify(connection.credentialRefs)}::jsonb`,
  ];
}

export async function saveGitHubRefreshCandidate(
  db: Db,
  connection: typeof toolConnections.$inferSelect,
  leaseId: string,
  values: Partial<typeof toolConnections.$inferInsert>,
  extraConditions: SQL[] = [],
): Promise<typeof toolConnections.$inferSelect> {
  return db.transaction(async (tx) => {
    const [application] = await tx
      .select({ status: toolApplications.status })
      .from(toolApplications)
      .where(
        and(
          eq(toolApplications.id, connection.applicationId),
          eq(toolApplications.companyId, connection.companyId),
        ),
      )
      .for("update")
      .limit(1);
    if (application?.status !== "active") {
      throw conflict("GitHub refresh application changed", {
        code: "oauth_refresh_superseded",
      });
    }
    const [updated] = await tx
      .update(toolConnections)
      .set(values)
      .where(
        and(
          eq(toolConnections.id, connection.id),
          eq(toolConnections.companyId, connection.companyId),
          ...gitHubConnectionSnapshot(connection),
          eq(toolConnections.status, "active"),
          eq(toolConnections.enabled, true),
          sql`${toolConnections.config} -> 'oauth' -> 'refreshLease' ->> 'id' = ${leaseId}`,
          ...extraConditions,
        ),
      )
      .returning();
    if (!updated) {
      throw conflict("OAuth credentials changed while refresh was in progress. Retry the request.", {
        code: "oauth_refresh_superseded",
        retryable: true,
      });
    }
    return updated;
  });
}

export async function adoptGitHubOAuthConnection(
  db: Db,
  previous: typeof toolConnections.$inferSelect,
  values: Partial<typeof toolConnections.$inferInsert>,
  onNativeAdopt?: (tx: Parameters<Parameters<Db["transaction"]>[0]>[0], saved: typeof toolConnections.$inferSelect) => Promise<void>,
): Promise<typeof toolConnections.$inferSelect> {
  return db.transaction(async (tx) => {
    const [application] = await tx
      .select()
      .from(toolApplications)
      .where(
        and(
          eq(toolApplications.id, previous.applicationId),
          eq(toolApplications.companyId, previous.companyId),
        ),
      )
      .for("update")
      .limit(1);
    if (!application || application.status === "archived" || application.status === "disabled") {
      throw conflict("GitHub app was disabled or archived during sign-in", {
        code: "github_oauth_target_changed",
      });
    }
    const [updated] = await tx
      .update(toolConnections)
      .set(values)
      .where(
        and(
          eq(toolConnections.id, previous.id),
          eq(toolConnections.companyId, previous.companyId),
          ...gitHubConnectionSnapshot(previous),
          ne(toolConnections.status, "archived"),
        ),
      )
      .returning();
    if (!updated) {
      throw conflict("GitHub setup changed before authorization was saved. Reconnect.", {
        code: "github_oauth_target_changed",
      });
    }
    await tx
      .update(toolApplications)
      .set({ status: "active", updatedAt: new Date() })
      .where(
        and(
          eq(toolApplications.id, previous.applicationId),
          eq(toolApplications.companyId, previous.companyId),
        ),
      );
    if (onNativeAdopt) await onNativeAdopt(tx, updated);
    return updated;
  });
}
