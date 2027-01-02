import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractLocalWorkspaceGitPatch } from "./propose-pull-request-extractors.js";

describe("extractLocalWorkspaceGitPatch", () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it("sees an edit of the same size made in the same second as the last index write", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pr-extract-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir!, ...args], { stdio: "pipe" });
    git("init", "-b", "main");
    // Only the modification time is under the test's control, not the change time.
    git("config", "core.trustctime", "false");
    const file = path.join(dir, "answer.ts");
    const index = path.join(dir, ".git", "index");
    const second = Math.floor(Date.now() / 1000) - 60;

    await writeFile(file, "export const answer = 41;\n");
    await utimes(file, second, second);
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-m", "base");
    await utimes(index, second, second);
    const before = await stat(file);
    await writeFile(file, "export const answer = 42;\n");
    await utimes(file, second, second);
    expect((await stat(file)).size).toBe(before.size);

    const extracted = await extractLocalWorkspaceGitPatch({ workspaceRoot: dir, baseBranch: "main" });
    expect(extracted.files.map((entry) => entry.path)).toEqual(["answer.ts"]);
    expect(extracted.patch).toContain("+export const answer = 42;");
  });
});
