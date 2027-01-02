import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";

// Fork: a recorded process group is signalled only while its recorded leader can still be
// identified. The operating system may have given the number to somebody else's processes.
const support = await getEmbeddedPostgresTestSupport();
const describePosix = support.supported && process.platform !== "win32" ? describe : describe.skip;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describePosix("orphaned run cleanup with a dead process-group leader", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let unrelated: ChildProcess | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-dead-leader-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_SETUP_TIMEOUT_MS);

  afterEach(() => {
    if (unrelated?.pid && isPidAlive(unrelated.pid)) unrelated.kill("SIGKILL");
    unrelated = null;
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("does not kill a reused process group whose recorded leader is already dead", async () => {
    const deadLeader = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await new Promise<void>((resolve) => deadLeader.once("exit", () => resolve()));
    unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    const exited = new Promise<"exited">((resolve) => unrelated!.once("exit", () => resolve("exited")));
    expect(isPidAlive(unrelated.pid!)).toBe(true);

    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const startedAt = new Date(Date.now() - 60_000);
    await db.insert(companies).values({
      id: companyId, name: "Dead leader", issuePrefix: `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Runner", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system", status: "running",
      processPid: deadLeader.pid!, processGroupId: unrelated.pid!, processStartedAt: startedAt,
      startedAt, updatedAt: startedAt,
    });

    const heartbeat = heartbeatService(db);
    await heartbeat.reapOrphanedRuns();

    const outcome = await Promise.race([
      exited,
      new Promise<"alive">((resolve) => setTimeout(() => resolve("alive"), 1_000)),
    ]);
    expect(outcome).toBe("alive");
    await heartbeat.drainActiveRunExecutions();
  });
});
