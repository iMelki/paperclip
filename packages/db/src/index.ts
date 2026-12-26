export {
  createDb,
  getPostgresServerIdentity,
  getPostgresDataDirectory,
  ensurePostgresDatabase,
  resetPostgresDatabase,
  inspectMigrations,
  applyPendingMigrations,
  reconcilePendingMigrationHistory,
  type MigrationState,
  type PostgresServerIdentity,
  type MigrationHistoryReconcileResult,
  migratePostgresIfEmpty,
  type MigrationBootstrapResult,
  type Db,
} from "./client.js";
export {
  EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestSupport,
} from "./test-embedded-postgres.js";
export {
  reapWindowsTestProcessTree,
  readWindowsTestProcessIdentity,
  selectOwnedWindowsTestProcessTree,
  snapshotWindowsTestProcesses,
  type ReapWindowsTestProcessTreeResult,
  type WindowsTestProcessIdentity,
} from "./test-windows-process-tree.js";
export {
  runDatabaseBackup,
  runDatabaseRestore,
  formatDatabaseBackupResult,
  type BackupRetentionPolicy,
  type RunDatabaseBackupOptions,
  type RunDatabaseBackupResult,
  type RunDatabaseRestoreOptions,
} from "./backup-lib.js";
export {
  createEmbeddedPostgresLogBuffer,
  formatEmbeddedPostgresError,
} from "./embedded-postgres-error.js";
export {
  resolveEmbeddedPostgresLock,
  type EmbeddedPostgresLockOperations,
  type EmbeddedPostgresLockResult,
} from "./embedded-postgres-lock.js";
export {
  waitForEmbeddedPostgresReady,
  type EmbeddedPostgresReadinessOptions,
  type EmbeddedPostgresStartupIdentity,
} from "./embedded-postgres-readiness.js";
export {
  ensureLinuxSharedLibraryAliases,
  prepareEmbeddedPostgresNativeRuntime,
} from "./embedded-postgres-native.js";
export { issueRelations } from "./schema/issue_relations.js";
export { issueReferenceMentions } from "./schema/issue_reference_mentions.js";
export * from "./schema/index.js";
