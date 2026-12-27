import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBufferedTextFileWriter, runDatabaseBackup, type RunDatabaseBackupOptions } from "./backup-lib.js";
import { buildPgDumpInvocation, runPgDumpBackup, settleBackupChildPipeline } from "./backup-cli.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), postgres: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("postgres", () => ({ default: mocks.postgres }));
const fixtures: string[] = [];
const sql = "CREATE TABLE public.sample (id integer);\nINSERT INTO public.sample VALUES (42);\n";
// Synthetic only: never a live endpoint or credential.
const connectionString = "postgres://fixture:synthetic-secret@invalid.invalid/fixture";

async function fixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "paperclip-backup-cli-test-"));
  fixtures.push(dir);
  return dir;
}

function options(dir: string): RunDatabaseBackupOptions {
  return {
    connectionString,
    backupDir: dir,
    retention: { dailyDays: 0, weeklyWeeks: 0, monthlyMonths: 0 },
    backupEngine: "pg_dump",
    filenamePrefix: "fixture",
  };
}

function child(input: { exitCode?: number; spawnError?: Error; streamError?: Error; stderr?: string } = {}): ChildProcess {
  const process = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(process, { stdout, stderr });
  queueMicrotask(() => {
    if (input.stderr) stderr.write(input.stderr);
    if (input.streamError) stdout.destroy(input.streamError);
    else stdout.end(sql);
    stderr.end();
    if (input.spawnError) process.emit("error", input.spawnError);
    else process.emit("exit", input.exitCode ?? 0, null);
  });
  return process as ChildProcess;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.spawn.mockImplementation(() => child());
  mocks.postgres.mockImplementation(() => { throw new Error("Unexpected JavaScript backup fallback"); });
  vi.stubEnv("PAPERCLIP_PG_DUMP_PATH", "synthetic-pg-dump");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-04T00:00:00Z"));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  // The operator permits cleanup ONLY of these newly created synthetic fixtures.
  while (fixtures.length) {
    const dir = fixtures.pop()!;
    const parent = resolve(tmpdir()) + sep;
    if (!resolve(dir).startsWith(parent) || !basename(dir).startsWith("paperclip-backup-cli-test-")) {
      throw new Error("Refusing cleanup outside newly created fixture scope");
    }
    await rm(dir, { recursive: true });
  }
});

describe("settleBackupChildPipeline (upstream PR #13153 regression cases)", () => {
  it("prefers the child stderr error over the pipeline error", async () => {
    const childError = new Error("synthetic pg_dump stderr");
    await expect(settleBackupChildPipeline(Promise.reject(new Error("pipeline")), Promise.reject(childError)))
      .rejects.toBe(childError);
  });

  it("prefers spawn ENOENT over the pipeline error", async () => {
    const childError = Object.assign(new Error("missing synthetic client"), { code: "ENOENT" });
    await expect(settleBackupChildPipeline(Promise.reject(new Error("pipeline")), Promise.reject(childError)))
      .rejects.toBe(childError);
  });

  it("keeps the pipeline error when the child succeeds", async () => {
    const error = new Error("pipeline");
    await expect(settleBackupChildPipeline(Promise.reject(error), Promise.resolve())).rejects.toBe(error);
  });

  it("keeps the child error when the pipeline succeeds", async () => {
    const error = new Error("child");
    await expect(settleBackupChildPipeline(Promise.resolve(), Promise.reject(error))).rejects.toBe(error);
  });

  it("resolves only when both halves settle successfully", async () => {
    await expect(settleBackupChildPipeline(Promise.resolve(), Promise.resolve())).resolves.toBeUndefined();
  });

  it("consumes both rejections and waits for the second half", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const error = new Error("child");
    let rejectChild!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => { rejectChild = reject; });
    const result = settleBackupChildPipeline(Promise.reject(new Error("pipeline")), pending);
    const caught = expect(result).rejects.toBe(error);
    try {
      await Promise.resolve();
      rejectChild(error);
      await caught;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("pg_dump password handling", () => {
  it("never passes the password in argv and supplies it via PGPASSWORD only (query password wins, as in libpq)", async () => {
    const dir = await fixture();
    const url = "postgres://us%40er:p%40ss%2Fw%3Ard%25@db.example.invalid:5433/app%20db?sslmode=require&password=ignored-q";
    await runPgDumpBackup({ connectionString: url, backupFile: join(dir, "x.sql.gz"), connectTimeout: 5 });
    const [, args, spawnOptions] = mocks.spawn.mock.calls[0] as [
      string, string[], { env: NodeJS.ProcessEnv; windowsHide?: boolean; stdio?: unknown },
    ];
    const argv = args.join("\n");
    for (const secret of ["p@ss/w:rd%", "p%40ss%2Fw%3Ard%25", "ignored-q"]) expect(argv).not.toContain(secret);
    expect(spawnOptions).toMatchObject({ windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    expect(args[0]).toContain("sslmode=require");
    expect(args[0]).toContain("db.example.invalid:5433");
    expect(args[0]).toContain("us%40er");
    // libpq applies URI query parameters after userinfo, so the query password wins.
    expect(spawnOptions.env.PGPASSWORD).toBe("ignored-q");
    expect(buildPgDumpInvocation("postgres://u@h/db?password=q%40x&sslmode=require", 5, {}).env.PGPASSWORD).toBe("q@x");
    const plain = buildPgDumpInvocation("postgres://u:p%40ss%2Fw%3Ard%25@h/db?sslmode=require", 7, {});
    expect(plain.env).toMatchObject({ PGPASSWORD: "p@ss/w:rd%", PGCONNECT_TIMEOUT: "7" });
    expect(plain.args.join(" ")).not.toMatch(/p@ss|p%40ss/);
    expect(plain.args[0]).toBe("--dbname=postgres://u@h/db?sslmode=require");
  });

  it.each([
    ["%20", "postgres://u:pw@h/db?application_name=a%20b&password=q&sslmode=require", "postgres://u@h/db?application_name=a%20b&sslmode=require"],
    ["+ stays a literal plus", "postgres://u:pw@h/db?application_name=a+b&sslmode=require", "postgres://u@h/db?application_name=a+b&sslmode=require"],
    ["%2B", "postgres://u:pw@h/db?application_name=a%2Bb&password=q", "postgres://u@h/db?application_name=a%2Bb"],
    ["%3D in a value", "postgres://u:pw@h/db?options=-c%20statement_timeout%3D0&password=q&sslmode=require", "postgres://u@h/db?options=-c%20statement_timeout%3D0&sslmode=require"],
    ["multiple params, password first", "postgres://u@h/db?password=q&a=%2F%20+%3D&b=%41&c", "postgres://u@h/db?a=%2F%20+%3D&b=%41&c"],
    ["password last, fragment kept", "postgres://u@h/db?x=1%202&password=q#frag", "postgres://u@h/db?x=1%202#frag"],
    ["only password param drops the ?", "postgres://u@h/db?password=q", "postgres://u@h/db"],
    ["no password: byte-identical", "postgres://u@h:5433/d%20b?options=-c%20x%3D1&a=b+c", "postgres://u@h:5433/d%20b?options=-c%20x%3D1&a=b+c"],
    ["encoded key name", "postgres://u@h/db?pass%77ord=q&a=%20", "postgres://u@h/db?a=%20"],
  ])("keeps the other URL bytes untouched when stripping the password: %s", (_name, input, expected) => {
    const invocation = buildPgDumpInvocation(input, 5, {});
    expect(invocation.args[0]).toBe(`--dbname=${expected}`);
  });

  it("lets the last query password win over userinfo and redacts every password seen", () => {
    const both = buildPgDumpInvocation("postgres://u:from-userinfo@h/db?password=first&password=last-wins&sslmode=require", 5, {});
    expect(both.env.PGPASSWORD).toBe("last-wins");
    expect(both.args[0]).toBe("--dbname=postgres://u@h/db?sslmode=require");
    expect(both.secrets).toEqual(expect.arrayContaining(["from-userinfo", "first", "last-wins"]));
    expect(buildPgDumpInvocation("postgres://u:from-userinfo@h/db", 5, {}).env.PGPASSWORD).toBe("from-userinfo");
  });

  it.each([
    ["empty userinfo password", "postgres://u:@h/db", "postgres://u@h/db"],
    ["empty query password", "postgres://u@h/db?password=", "postgres://u@h/db"],
    ["empty query password beats userinfo", "postgres://u:from-userinfo@h/db?password=", "postgres://u@h/db"],
    ["empty userinfo password and no user", "postgres://:@h/db", "postgres://h/db"],
  ])("an explicit empty password overrides an inherited PGPASSWORD: %s", (_name, input, expectedDbname) => {
    const invocation = buildPgDumpInvocation(input, 5, { PGPASSWORD: "inherited-secret" });
    expect(invocation.env.PGPASSWORD).toBe("");
    expect(invocation.args[0]).toBe(`--dbname=${expectedDbname}`);
    expect(invocation.args.join(" ")).not.toContain("inherited-secret");
  });

  it("keeps an inherited PGPASSWORD for a URL with no password marker", () => {
    expect(buildPgDumpInvocation("postgres://u@h/db?sslmode=require", 5, { PGPASSWORD: "inherited" }).env.PGPASSWORD).toBe("inherited");
    expect(buildPgDumpInvocation("postgres://u@h/db?sslmode=require", 5, {}).env).not.toHaveProperty("PGPASSWORD");
  });

  it("decodes a query password as libpq does (percent only, plus stays plus)", () => {
    expect(buildPgDumpInvocation("postgres://u@h/db?password=a+b%2Bc%20d", 5, {}).env.PGPASSWORD).toBe("a+b+c d");
  });

  it("refuses sslpassword without echoing it, and never reaches argv", () => {
    for (const url of [
      "postgres://u@h/db?sslmode=require&sslpassword=key-pass-secret",
      "postgres://u@h/db?sslpass%77ord=key-pass-secret",
    ]) {
      const error = (() => { try { buildPgDumpInvocation(url, 5, {}); } catch (e) { return e as Error; } })();
      expect(error?.message).toMatch(/sslpassword/);
      expect(error?.message).not.toContain("key-pass-secret");
    }
  });

  it("surfaces the sslpassword refusal from the backup runner before spawning", async () => {
    const dir = await fixture();
    const error = await runPgDumpBackup({
      connectionString: "postgres://u@h/db?sslpassword=key-pass-secret", backupFile: join(dir, "x.sql.gz"), connectTimeout: 5,
    }).catch((v: unknown) => v);
    expect(String(error)).toMatch(/sslpassword/);
    expect(String(error)).not.toContain("key-pass-secret");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("redacts the decoded password from stderr even when only the decoded form appears", async () => {
    const dir = await fixture();
    mocks.spawn.mockImplementation(() => child({ exitCode: 1, stderr: "auth failed for p@ss/w:rd% and p%40ss%2Fw%3Ard%25 and q+x" }));
    const error = await runPgDumpBackup({
      connectionString: "postgres://u:p%40ss%2Fw%3Ard%25@h/db?password=q%2Bx", backupFile: join(dir, "x.sql.gz"), connectTimeout: 5,
    }).catch((v: unknown) => v);
    expect(String(error)).toContain("auth failed for *** and *** and ***");
    expect(String(error)).not.toMatch(/p@ss|p%40ss|q\+x/);
    const onlyDecoded = buildPgDumpInvocation("postgres://u:p%40ss@h/db", 5, {});
    expect(onlyDecoded.secrets).toContain("p@ss");
  });

  it("never mutates process.env.PGPASSWORD; the password reaches only the child env", async () => {
    const url = "postgres://u:child-only-pw@h/db";
    for (const before of [undefined, "operator-sentinel"]) {
      vi.stubEnv("PGPASSWORD", before);
      const dir = await fixture();
      mocks.spawn.mockImplementation(() => child());
      await runPgDumpBackup({ connectionString: url, backupFile: join(dir, "x.sql.gz"), connectTimeout: 5 });
      const [, , spawnOptions] = mocks.spawn.mock.calls.at(-1) as [string, string[], { env: NodeJS.ProcessEnv }];
      expect(spawnOptions.env.PGPASSWORD).toBe("child-only-pw");
      expect(process.env.PGPASSWORD).toBe(before);
      expect(JSON.stringify(process.env)).not.toContain("child-only-pw");
    }
  });

  it("keeps an inherited PGPASSWORD when the URL has no password and rejects non-URL strings without echoing them", () => {
    expect(buildPgDumpInvocation("postgres://u@h/db", 5, { PGPASSWORD: "inherited" }).env.PGPASSWORD).toBe("inherited");
    expect(() => buildPgDumpInvocation("host=h password=topsecret dbname=d", 5)).toThrowError(
      expect.not.objectContaining({ message: expect.stringContaining("topsecret") }),
    );
  });

  it("redacts the password from captured pg_dump stderr", async () => {
    const dir = await fixture();
    mocks.spawn.mockImplementation(() => child({ exitCode: 1, stderr: "failed for synthetic-secret here" }));
    const error = await runPgDumpBackup({ connectionString, backupFile: join(dir, "x.sql.gz"), connectTimeout: 5 }).catch((v: unknown) => v);
    expect(String(error)).toContain("failed for *** here");
    expect(String(error)).not.toContain("synthetic-secret");
  });
});

describe("runDatabaseBackup with pg_dump", () => {
  it("preserves buffered SQL line boundaries", async () => {
    const dir = await fixture();
    const path = join(dir, "buffered.sql");
    const writer = createBufferedTextFileWriter(path, 16);
    const lines = ["-- header", "BEGIN;", "", "INSERT INTO sample VALUES (42);", "-- footer"];
    for (const line of lines) writer.emit(line);
    await writer.close();
    expect(await readFile(path, "utf8")).toBe(lines.join("\n"));
  });

  it("dumps through pg_dump and still prunes by retention", async () => {
    const dir = await fixture();
    const old = join(dir, "fixture-20000101-000000.sql.gz");
    await writeFile(old, "new synthetic historical fixture");
    await utimes(old, new Date("2000-01-01T00:00:00Z"), new Date("2000-01-01T00:00:00Z"));
    const database = Object.assign(vi.fn().mockResolvedValue([]), { end: vi.fn().mockResolvedValue(undefined) });
    mocks.postgres.mockReturnValue(database);
    const result = await runDatabaseBackup({ ...options(dir), backupEngine: "auto" });
    expect(result).toMatchObject({ prunedCount: 1 });
    expect(gunzipSync(await readFile(result.backupFile)).toString()).toBe(sql);
    expect(await readdir(dir)).toEqual([basename(result.backupFile)]);
    expect(database.end).toHaveBeenCalledTimes(1);
  });
});
