import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDatabaseBackup } from "@paperclipai/db";
import { createDatabaseBackupOwner } from "../services/database-backup-owner.js";

// Fork #125, re-ported onto upstream's backup owner (sync 2026-12-24): the
// PAPERCLIP_DB_BACKUP_PRESERVE_ALL opt-in selects native pg_dump with no pruning.
vi.mock("@paperclipai/db", async importOriginal => ({ ...await importOriginal<typeof import("@paperclipai/db")>(), runDatabaseBackup: vi.fn() }));
let directory: string;
const policy = { dailyDays: 14, weeklyWeeks: 4, monthlyMonths: 6 };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const owner = () => createDatabaseBackupOwner({ connectionString: "unused", backupDir: directory, getRetention: async () => policy, logger });

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "backup-owner-fork-"));
  vi.mocked(runDatabaseBackup).mockReset().mockResolvedValue({ backupFile: path.join(directory, "x.sql.gz"), sizeBytes: 1, prunedCount: 0 });
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });

describe("database backup owner preserve-all opt-in", () => {
  it.each(["manual", "scheduled"] as const)("selects strict native preservation for %s backups when opted in", async (trigger) => {
    vi.stubEnv("PAPERCLIP_DB_BACKUP_PRESERVE_ALL", "1");
    await owner()(trigger);
    expect(vi.mocked(runDatabaseBackup)).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      backupDir: directory, retention: policy, filenamePrefix: "paperclip", backupEngine: "pg_dump", preserveAll: true,
    }));
  });

  it.each([undefined, "", "0", "false"])("keeps retention-driven backups by default (flag=%s)", async (flag) => {
    vi.stubEnv("PAPERCLIP_DB_BACKUP_PRESERVE_ALL", flag);
    await owner()("manual");
    const options = vi.mocked(runDatabaseBackup).mock.calls[0]?.[0];
    expect(options).not.toHaveProperty("preserveAll");
    expect(options).not.toHaveProperty("backupEngine");
  });
});
