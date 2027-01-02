#!/usr/bin/env node
/**
 * Asks pnpm whether the lockfile in the git index still matches the package
 * manifests in the git index. Exit 0 means it does.
 *
 * The pre-commit check uses this for a package.json edit that comes without a
 * lockfile change. Many such edits need none, for example a changed script. An
 * edit that needs a new lockfile fails here.
 *
 * It reads the index and not the working tree. Otherwise an updated lockfile
 * that nobody staged would let the commit through.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Everything `pnpm install --frozen-lockfile` compares with the lockfile.
const INPUTS = [
  "package.json",
  ":(glob)**/package.json",
  ":(glob)**/.npmrc",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  ".pnpmfile.cjs",
  "patches",
];

function git(args, cwd, input) {
  const result = spawnSync("git", args, {
    cwd,
    input,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.error?.message ?? result.stderr}`);
  }
  return result.stdout;
}

export function checkStagedLockfile(repoRoot) {
  const copy = mkdtempSync(path.join(tmpdir(), "paperclip-staged-lockfile-"));
  try {
    const files = git(["ls-files", "-z", "--", ...INPUTS], repoRoot);
    if (!files.toString().split("\0").includes("pnpm-lock.yaml")) {
      return { ok: false, output: "The commit has no pnpm-lock.yaml." };
    }
    const prefix = `${copy.split(path.sep).join("/")}/`;
    git(["checkout-index", "-z", "--stdin", `--prefix=${prefix}`], repoRoot, files);
    const result = spawnSync(
      "pnpm",
      ["install", "--lockfile-only", "--frozen-lockfile", "--ignore-scripts", "--offline"],
      {
        cwd: copy,
        encoding: "utf8",
        // A bare `pnpm` on Windows is pnpm.cmd, which needs the shell to resolve.
        shell: process.platform === "win32",
        timeout: 120_000,
        windowsHide: true,
      },
    );
    const output = result.error?.message ?? `${result.stdout}${result.stderr}`.trim();
    return { ok: !result.error && result.status === 0, output };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ok, output } = checkStagedLockfile(process.cwd());
  if (!ok) {
    console.error(output);
    process.exitCode = 1;
  }
}
