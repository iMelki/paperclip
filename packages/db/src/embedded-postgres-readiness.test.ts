import { describe, expect, it, vi } from "vitest";
import { waitForEmbeddedPostgresReady } from "./embedded-postgres-readiness.js";

const lock = (pid: number, dataDir = "C:/paperclip/db", port = 54329) => `${pid}\n${dataDir}\n0\n${port}\n`;
const serverIdentity = (dataDirectory = "C:/paperclip/db", port = 54329) => ({
  dataDirectory,
  port,
  postmasterStartTime: "2026-10-18 05:00:00+00",
});

describe("embedded PostgreSQL startup readiness", () => {
  it("waits for stale lock replacement and matching database identity", async () => {
    let currentLock = lock(123);
    const readLockFile = vi.fn(() => {
      const raw = currentLock;
      if (readLockFile.mock.calls.length === 1) currentLock = lock(456);
      return raw;
    });
    const getServerIdentity = vi.fn(async () => serverIdentity());

    await expect(waitForEmbeddedPostgresReady(
      "postgres://paperclip:paperclip@127.0.0.1:54329/postgres",
      "C:/paperclip/db/postmaster.pid",
      "C:/paperclip/db",
      54329,
      {
        previousPid: 123,
        readLockFile,
        isProcessRunning: () => true,
        getServerIdentity,
        pollIntervalMs: 1,
      },
    )).resolves.toEqual({ pid: 456, dataDir: "C:/paperclip/db", ...serverIdentity() });

    expect(getServerIdentity).toHaveBeenCalledTimes(1);
    expect(readLockFile).toHaveBeenCalledTimes(3);
  });

  it("retries transient connection refusal before accepting a matching identity", async () => {
    const getServerIdentity = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue(serverIdentity());
    const result = await waitForEmbeddedPostgresReady(
      "postgres://paperclip:paperclip@127.0.0.1:54329/postgres",
      "C:/paperclip/db/postmaster.pid",
      "C:/paperclip/db",
      54329,
      { readLockFile: () => lock(456), isProcessRunning: () => true, getServerIdentity, pollIntervalMs: 1 },
    );

    expect(result.pid).toBe(456);
    expect(getServerIdentity).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["wrong data directory", lock(456, "C:/other/db"), 54329, "C:/other/db"],
    ["wrong port", lock(456, "C:/paperclip/db", 54330), 54329, "C:/paperclip/db"],
  ])("refuses a %s lock before probing or accepting a database", async (_name, raw, port, dataDir) => {
    const getServerIdentity = vi.fn(async () => serverIdentity(dataDir as string, port as number));
    await expect(waitForEmbeddedPostgresReady(
      "postgres://paperclip:paperclip@127.0.0.1:54329/postgres",
      "C:/paperclip/db/postmaster.pid",
      "C:/paperclip/db",
      port as number,
      { readLockFile: () => raw as string, isProcessRunning: () => true, getServerIdentity, pollIntervalMs: 1 },
    )).rejects.toThrow("identifies a different data directory or port");
    expect(getServerIdentity).not.toHaveBeenCalled();
  });

  it("refuses a responding PostgreSQL server with a different data directory", async () => {
    await expect(waitForEmbeddedPostgresReady(
      "postgres://paperclip:paperclip@127.0.0.1:54329/postgres",
      "C:/paperclip/db/postmaster.pid",
      "C:/paperclip/db",
      54329,
      {
        readLockFile: () => lock(456),
        isProcessRunning: () => true,
        getServerIdentity: async () => serverIdentity("C:/other/db"),
        pollIntervalMs: 1,
      },
    )).rejects.toThrow("serving a different data directory");
  });

  it("fails closed when readiness times out", async () => {
    const getServerIdentity = vi.fn(async () => null);
    await expect(waitForEmbeddedPostgresReady(
      "postgres://paperclip:paperclip@127.0.0.1:54329/postgres",
      "C:/paperclip/db/postmaster.pid",
      "C:/paperclip/db",
      54329,
      {
        readLockFile: () => lock(456),
        isProcessRunning: () => true,
        getServerIdentity,
        timeoutMs: 5,
        pollIntervalMs: 1,
      },
    )).rejects.toThrow("did not become verifiably ready");
    expect(getServerIdentity).toHaveBeenCalled();
  });

  it("passes only the remaining readiness budget to each identity query", async () => {
    const timeouts: number[] = [];
    await expect(waitForEmbeddedPostgresReady(
      "postgres://paperclip:paperclip@127.0.0.1:54329/postgres",
      "C:/paperclip/db/postmaster.pid",
      "C:/paperclip/db",
      54329,
      {
        readLockFile: () => lock(456),
        isProcessRunning: () => true,
        getServerIdentity: async (_url, timeoutMs) => {
          timeouts.push(timeoutMs ?? -1);
          return null;
        },
        timeoutMs: 20,
        pollIntervalMs: 100,
      },
    )).rejects.toThrow("did not become verifiably ready");
    expect(timeouts.length).toBeGreaterThan(0);
    expect(timeouts.every((value) => value > 0 && value <= 1_000)).toBe(true);
  });
});
