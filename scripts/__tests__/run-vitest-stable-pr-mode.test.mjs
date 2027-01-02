import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { discoverWorkspacePackagePaths, ensureAllWorkspaceLinksCurrent } from "../ensure-workspace-package-links.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("ensure-workspace-package-links discovers workspace packages and repairs stale links without tsx", { skip: process.platform === "win32" }, async () => {
  const discovered = discoverWorkspacePackagePaths(repoRoot);
  for (const name of ["@paperclipai/server", "@paperclipai/ui", "@paperclipai/shared", "@paperclipai/db", "@paperclipai/plugin-sdk", "paperclipai"]) {
    assert.ok(discovered.has(name), `expected workspace package ${name}`);
  }

  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "ws-links-fixture-"));
  const { mkdirSync, symlinkSync, realpathSync } = await import("node:fs");
  try {
    const sharedDir = path.join(fixtureRoot, "packages", "shared");
    const staleDir = path.join(fixtureRoot, "stale-target");
    const serverDir = path.join(fixtureRoot, "server");
    mkdirSync(path.join(sharedDir, "src"), { recursive: true });
    mkdirSync(staleDir, { recursive: true });
    mkdirSync(path.join(serverDir, "node_modules", "@paperclipai"), { recursive: true });
    writeFileSync(path.join(sharedDir, "package.json"), JSON.stringify({ name: "@paperclipai/shared" }));
    writeFileSync(path.join(serverDir, "package.json"), JSON.stringify({
      name: "@paperclipai/server",
      dependencies: { "@paperclipai/shared": "workspace:*" },
    }));
    symlinkSync(staleDir, path.join(serverDir, "node_modules", "@paperclipai", "shared"));

    await ensureAllWorkspaceLinksCurrent(fixtureRoot);
    assert.equal(
      realpathSync(path.join(serverDir, "node_modules", "@paperclipai", "shared")),
      realpathSync(sharedDir),
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
