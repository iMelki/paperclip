import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  embeddedPostgresCtorMock,
  resolveEmbeddedPostgresLockMock,
  ensurePostgresDatabaseMock,
  waitForEmbeddedPostgresReadyMock,
} = vi.hoisted(() => ({
  embeddedPostgresCtorMock: vi.fn(),
  resolveEmbeddedPostgresLockMock: vi.fn(),
  ensurePostgresDatabaseMock: vi.fn(),
  waitForEmbeddedPostgresReadyMock: vi.fn(async () => ({
    pid: 456,
    dataDir: "C:/paperclip-synthetic/db",
    port: 54329,
    dataDirectory: "C:/paperclip-synthetic/db",
    postmasterStartTime: "2026-10-18 05:00:00+00",
  })),
}));

vi.mock("./runtime-config.js", () => ({
  resolveDatabaseTarget: vi.fn(() => ({
    mode: "embedded-postgres",
    dataDir: "C:/paperclip-synthetic/db",
    port: 54329,
    source: "synthetic",
  })),
}));

vi.mock("./embedded-postgres-lock.js", () => ({
  resolveEmbeddedPostgresLock: resolveEmbeddedPostgresLockMock,
}));

vi.mock("./embedded-postgres-readiness.js", () => ({
  waitForEmbeddedPostgresReady: waitForEmbeddedPostgresReadyMock,
}));

vi.mock("./client.js", () => ({
  ensurePostgresDatabase: ensurePostgresDatabaseMock,
  getPostgresDataDirectory: vi.fn(),
}));

vi.mock("./embedded-postgres-native.js", () => ({
  prepareEmbeddedPostgresNativeRuntime: vi.fn(async () => undefined),
}));

vi.mock("embedded-postgres", () => ({ default: embeddedPostgresCtorMock }));

import { resolveMigrationConnection } from "./migration-runtime.js";

describe("embedded migration startup lock handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveEmbeddedPostgresLockMock.mockRejectedValue(
      new Error("Cannot establish whether embedded PostgreSQL pid 123 is running"),
    );
  });

  it("refuses uncertain lock identity before initializing or starting PostgreSQL", async () => {
    await expect(resolveMigrationConnection()).rejects.toThrow(
      "Cannot establish whether embedded PostgreSQL pid 123 is running",
    );

    expect(resolveEmbeddedPostgresLockMock).toHaveBeenCalledTimes(1);
    expect(embeddedPostgresCtorMock).not.toHaveBeenCalled();
    expect(ensurePostgresDatabaseMock).not.toHaveBeenCalled();
  });

  it("leaves a confirmed stale PID file untouched and delegates recovery to PostgreSQL", async () => {
    const instance = {
      initialise: vi.fn(async () => undefined),
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    embeddedPostgresCtorMock.mockImplementation(function MockEmbeddedPostgres() {
      return instance;
    });
    resolveEmbeddedPostgresLockMock.mockResolvedValue({ state: "stale", pid: 123, port: 54329 });

    const connection = await resolveMigrationConnection();

    expect(instance.start).toHaveBeenCalledTimes(1);
    expect(waitForEmbeddedPostgresReadyMock).toHaveBeenCalledTimes(1);
    expect(ensurePostgresDatabaseMock).toHaveBeenCalledTimes(1);
    expect(waitForEmbeddedPostgresReadyMock.mock.invocationCallOrder[0])
      .toBeLessThan(ensurePostgresDatabaseMock.mock.invocationCallOrder[0]!);
    expect(connection.source).toBe(`embedded-postgres@${embeddedPostgresCtorMock.mock.calls[0]?.[0]?.port}`);
  });

  it("does not create the app database when startup readiness cannot be proven", async () => {
    const instance = {
      initialise: vi.fn(async () => undefined),
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    embeddedPostgresCtorMock.mockImplementation(function MockEmbeddedPostgres() {
      return instance;
    });
    resolveEmbeddedPostgresLockMock.mockResolvedValue({ state: "stale", pid: 123, port: 54329 });
    waitForEmbeddedPostgresReadyMock.mockRejectedValueOnce(new Error("readiness timeout"));

    await expect(resolveMigrationConnection()).rejects.toThrow("readiness timeout");
    expect(waitForEmbeddedPostgresReadyMock).toHaveBeenCalledTimes(1);
    expect(ensurePostgresDatabaseMock).not.toHaveBeenCalled();
  });

  it("waits for a concurrent PostgreSQL startup to replace its old PID before database access", async () => {
    resolveEmbeddedPostgresLockMock.mockResolvedValue({ state: "starting", pid: 123, port: 54329 });

    const connection = await resolveMigrationConnection();

    expect(embeddedPostgresCtorMock).not.toHaveBeenCalled();
    expect(waitForEmbeddedPostgresReadyMock).toHaveBeenCalledWith(
      "postgres://paperclip:paperclip@127.0.0.1:54329/postgres",
      expect.stringContaining("postmaster.pid"),
      "C:/paperclip-synthetic/db",
      54329,
      { previousPid: 123 },
    );
    expect(waitForEmbeddedPostgresReadyMock.mock.invocationCallOrder[0])
      .toBeLessThan(ensurePostgresDatabaseMock.mock.invocationCallOrder[0]!);
    expect(connection.source).toBe("embedded-postgres@54329");
  });
});
