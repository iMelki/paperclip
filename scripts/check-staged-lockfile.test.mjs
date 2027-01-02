import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}
`;
const MANIFEST = { name: "fixture", version: "1.0.0", private: true };
const UPDATE = /changed without pnpm-lock\.yaml/;

// The hook runs with the repository's own GIT_DIR and GIT_INDEX_FILE set.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "paperclip-lockfile-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd: root, env, stdio: "pipe" },
    );
  const write = (file, text) => writeFileSync(path.join(root, file), text);
  const manifest = (extra) => write("package.json", `${JSON.stringify({ ...MANIFEST, ...extra })}\n`);

  mkdirSync(path.join(root, "scripts"));
  for (const file of ["pre-commit-check.sh", "check-staged-lockfile.mjs"]) {
    cpSync(path.join(scripts, file), path.join(root, "scripts", file));
  }
  manifest({});
  write("pnpm-lock.yaml", LOCKFILE);
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "base");

  const check = () =>
    spawnSync(process.execPath, ["scripts/check-staged-lockfile.mjs"], { cwd: root, env, encoding: "utf8" });
  // Only the lockfile step is under test, so stop the script right after it.
  const hook = (...args) => {
    const source = readFileSync(path.join(root, "scripts/pre-commit-check.sh"), "utf8");
    const step = source.slice(0, source.indexOf('echo "✓ Running TypeScript check'));
    assert.notEqual(step, "");
    write("scripts/lockfile-step.sh", `${step}\nexit "$FAILED"\n`);
    return spawnSync("sh", ["scripts/lockfile-step.sh", ...args], { cwd: root, env, encoding: "utf8" });
  };
  return { check, git, hook, manifest, write };
}

const posix = { skip: process.platform === "win32" && "runs the sh version of the check" };

test("a package.json edit passes when the lockfile already matches it", posix, (t) => {
  const { git, hook, manifest } = fixture(t);
  manifest({ scripts: { hello: "echo hello" } });
  git("add", "package.json");
  const result = hook();
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("a package.json edit that needs a new lockfile is stopped", posix, (t) => {
  const { git, hook, manifest } = fixture(t);
  manifest({ dependencies: { "left-pad": "1.3.0" } });
  git("add", "package.json");
  const result = hook();
  assert.equal(result.status, 1);
  assert.match(result.stdout, UPDATE);
  assert.match(result.stderr, /ERR_PNPM_OUTDATED_LOCKFILE/);
});

test("changed overrides are stopped too", (t) => {
  const { check, git, manifest } = fixture(t);
  manifest({ pnpm: { overrides: { "left-pad": "1.3.0" } } });
  git("add", "package.json");
  assert.equal(check().status, 1);
});

test("it judges what is staged, not what is in the working tree", (t) => {
  const { check, git, manifest } = fixture(t);
  manifest({ dependencies: { "left-pad": "1.3.0" } });
  git("add", "package.json");
  manifest({});
  assert.equal(check().status, 1);
});

test("a workspace config edit still needs the lockfile", posix, (t) => {
  const { git, hook, manifest, write } = fixture(t);
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n  - tools/*\n");
  manifest({ scripts: { hello: "echo hello" } });
  git("add", ".");
  const result = hook();
  assert.equal(result.status, 1);
  assert.match(result.stdout, UPDATE);
});

test("a commit without a lockfile is stopped", (t) => {
  const { check, git } = fixture(t);
  git("rm", "-q", "--cached", "pnpm-lock.yaml");
  assert.equal(check().status, 1);
});

test("the Windows version calls the same check, for package.json only", () => {
  const source = readFileSync(path.join(scripts, "pre-commit-check.ps1"), "utf8");
  assert.match(source, /-not \(Test-StagedMatch '\^pnpm-workspace\\\.yaml\$'\)\) \{[^}]*node scripts\/check-staged-lockfile\.mjs/);
});
