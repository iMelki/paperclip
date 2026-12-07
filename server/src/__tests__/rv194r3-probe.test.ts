// Reviewer scratch probe for PR #194 round 3. Not part of the PR; deleted after the review.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

const { probe, warn } = vi.hoisted(() => ({ probe: vi.fn(), warn: vi.fn() }));
vi.mock("@paperclipai/db", () => ({ getPostgresDataDirectory: probe }));
vi.mock("../middleware/logger.js", () => ({ logger: { warn } }));

import { EmbeddedPostgresLockRefusal, readRunningEmbeddedPostgres } from "../embedded-postgres-reuse.js";
import { latestServerLogEpisode, readinessProbeUrl } from "../embedded-postgres-start-wait.js";

const READY = "LOG:  database system is ready to accept connections";
const RECOVERY = [
  "LOG:  database system was interrupted; last known up at 2026-10-26 07:00:00 UTC",
  "LOG:  database system was not properly shut down; automatic recovery in progress",
  "LOG:  redo in progress, elapsed time: 70.00 s, current LSN: 0/1A2B3C4",
];
const PID = 424242;

async function refusal(lines: string[], owners: Array<{ pid: number; command: string }> | null, name: string | null) {
  const dataDir = mkdtempSync(join(tmpdir(), "rv194r3-probe-"));
  writeFileSync(join(dataDir, "PG_VERSION"), "18\n");
  writeFileSync(join(dataDir, "postmaster.pid"), `${PID}\n${dataDir}\n1700000000\n55432\n\nlocalhost\n\nstarting\n`);
  writeFileSync(join(dataDir, "server.log"), lines.join("\r\n"));
  probe.mockRejectedValue(new Error("the database system is not yet accepting connections"));
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  try {
    const error = await readRunningEmbeddedPostgres(dataDir, 55432, (p) => `postgres://u:p@127.0.0.1:${p}/postgres`, {
      startLockHeld: true,
      readProcessName: async () => name,
      listPostgresProcesses: async () => owners,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(EmbeddedPostgresLockRefusal);
    return (error as Error).message;
  } finally {
    kill.mockRestore();
  }
}

describe("rv194r3 probes", () => {
  it("A1: unverified owner (process list unreadable) + recovery log: no wait warning", async () => {
    const message = await refusal([...RECOVERY], null, "postgres.exe");
    console.log("A1:", message);
    expect(message).not.toContain("Do not stop it");
  });

  it("A2: unverified owner (empty list) + recovery log: no wait warning", async () => {
    const message = await refusal([...RECOVERY], [], "postgres.exe");
    console.log("A2:", message);
    expect(message).not.toContain("Do not stop it");
  });

  it("A3: owner listed with no command line (undecided) + recovery log: explicit stop command", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rv194r3-probe-"));
    writeFileSync(join(dataDir, "PG_VERSION"), "18\n");
    writeFileSync(join(dataDir, "postmaster.pid"), `${PID}\n${dataDir}\n1700000000\n55432\n\nlocalhost\n\nstarting\n`);
    writeFileSync(join(dataDir, "server.log"), RECOVERY.join("\r\n"));
    probe.mockRejectedValue(new Error("the database system is not yet accepting connections"));
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const error = await readRunningEmbeddedPostgres(dataDir, 55432, (p) => `postgres://u:p@127.0.0.1:${p}/postgres`, {
      startLockHeld: true,
      readProcessName: async () => "postgres.exe",
      listPostgresProcesses: async (_dir, undecided) => {
        undecided?.push({ pid: PID, command: "postgres.exe" });
        return [];
      },
    }).catch((e) => e);
    kill.mockRestore();
    const message = (error as Error).message;
    console.log("A3:", message);
    expect(message).not.toContain("Do not stop it");
    expect(message).toMatch(new RegExp(`\`(kill|taskkill /PID) ${PID}\``));
  });

  it("B: very large log", async () => {
    const filler = "LOG:  checkpoint complete: wrote 12 buffers (0.1%); 0 WAL file(s) added, 0 removed, 0 recycled\r\n";
    const big = filler.repeat(Math.ceil((64 * 1024 * 1024) / filler.length)) + RECOVERY.join("\r\n");
    const t0 = performance.now();
    expect(latestServerLogEpisode(big)).toBe("recovering");
    console.log(`B: 64 MB episode scan ${Math.round(performance.now() - t0)} ms`);
    const t1 = performance.now();
    const message = await refusal([big], [{ pid: PID, command: "postgres -D x" }], "postgres.exe");
    console.log(`B: 64 MB refusal ${Math.round(performance.now() - t1)} ms`);
    expect(message).toContain("Do not stop it");
  }, 60_000);

  it("C: ready line split by an interleaved write stays 'recovering' (safe direction)", () => {
    const log = [...RECOVERY, "LOG:  database system is ready to LOG:  checkpoint starting: time", "accept connections"].join("\r\n");
    expect(latestServerLogEpisode(log)).toBe("recovering");
  });

  it("D: window after a crash, before the startup process logs recovery", () => {
    const log = [READY, "LOG:  server process (PID 9) was terminated by exception 0xC0000005",
      "LOG:  terminating any other active server processes", "LOG:  all server processes terminated; reinitializing"].join("\r\n");
    console.log("D:", latestServerLogEpisode(log));
  });

  it("E: two messages merged on one line (ready first, then recovery)", () => {
    console.log("E:", latestServerLogEpisode(`${READY}LOG:  redo in progress, elapsed time: 10.00 s`));
  });

  it("F: postgres.js reads connect_timeout from the probe URL and does not forward it", async () => {
    const entry = resolve(__dirname, "../../../packages/db/node_modules/postgres/src/index.js");
    const postgres = (await import(pathToFileURL(entry).href)).default;
    const base = "postgres://u%3Fx:p%3Fw%26z@127.0.0.1:54329/postgres";
    for (const [url, want] of [
      [readinessProbeUrl(base, 2_500), 3],
      [readinessProbeUrl(`${base}?connect_timeout=99`, 4_000), 4],
      [readinessProbeUrl(`${base}?sslmode=disable`, 1), 1],
      [readinessProbeUrl("postgres://u:p@localhost/postgres?host=%2Ftmp", 7_000), 7],
    ] as const) {
      const sql = postgres(url, { max: 1, onnotice: () => {} });
      console.log("F:", url.replace(/\/\/[^@]*@/, "//***@"), "->", sql.options.connect_timeout, JSON.stringify(sql.options.connection));
      expect(sql.options.connect_timeout).toBe(want);
      expect(sql.options.connection).not.toHaveProperty("connect_timeout");
      expect(sql.options.pass).toBe(url.includes("p%3Fw") ? "p?w&z" : "p");
      await sql.end();
    }
  });
});
