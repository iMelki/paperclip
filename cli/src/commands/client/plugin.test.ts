import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerPluginCommands } from "./plugin.js";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";

async function run(args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerPluginCommands(program);
  await program.parseAsync(
    [...args, "--api-base", "http://localhost:3100", "--api-key", "board-token"],
    { from: "user" },
  );
}

describe("company-scoped plugin commands", () => {
  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_COMPANY_ID", COMPANY_ID);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    [["plugin", "logs", "plug"], "plug/logs"],
    [["plugin", "job:runs", "plug", "job1"], "plug/jobs/job1/runs"],
    [["plugin", "dashboard", "plug"], "plug/dashboard"],
  ])("uses the saved company when %j names none", async (args, path) => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response("[]", {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await run(args);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `http://localhost:3100/api/plugins/${path}?companyId=${COMPANY_ID}`,
    ]);
  });
});
