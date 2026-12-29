import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = path.join(root, "scripts/ci/with-owned-root.sh");
const run = (command, args) => spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: 60_000 });
// A user namespace that knows only us, like the one the self-hosted runner works in.
const foreign = ["--user", "--map-current-user"];
const namespaces = run("unshare", [...foreign, "--keep-caps", "--mount", "true"]).status === 0;

test("passes arguments and the exit code through", () => {
  const result = run("bash", [script, process.execPath, "-e", "console.log(process.argv[1]); process.exit(7)", "two words"]);
  assert.equal(result.status, 7, result.stderr);
  assert.equal(result.stdout, "two words\n");
  assert.equal(run("bash", [script]).status, 2);
});

test("gives the command folders of its own, without any extra permission", { skip: namespaces ? false : "this machine allows no user namespaces" }, () => {
  const probe = `
    const { statSync, readFileSync, readdirSync } = require("node:fs");
    const { dirname } = require("node:path");
    const owners = [];
    for (let directory = dirname(process.cwd()); ; directory = dirname(directory)) {
      const { uid, mode } = statSync(directory);
      owners.push([directory, uid === process.getuid() || uid === 0, mode & 0o002]);
      if (directory === "/") break;
    }
    console.log(JSON.stringify({ cwd: process.cwd(), owners, uid: process.getuid(), leftover: readdirSync("/").includes(".old-root"),
      capabilities: /CapEff:\\s*(\\w+)/.exec(readFileSync("/proc/self/status", "utf8"))[1] }));`;
  const result = run("unshare", [...foreign, "bash", script, process.execPath, "-e", probe]);
  assert.equal(result.status, 0, result.stderr);
  const seen = JSON.parse(result.stdout);
  assert.equal(seen.cwd, path.resolve(root));
  assert.equal(seen.uid, process.getuid());
  assert.deepEqual(seen.owners.filter(([, ours, open]) => !ours || open), []);
  assert.equal(Number.parseInt(seen.capabilities, 16), 0);
  assert.equal(seen.leftover, false);
});

test("closes the files and folders in the workspace, and the folders above it, that a group can write to", { skip: namespaces ? false : "this machine allows no user namespaces" }, (t) => {
  const above = mkdtempSync(path.join(tmpdir(), "owned-root-"));
  t.after(() => rmSync(above, { recursive: true, force: true }));
  const workspace = path.join(above, "work", "checkout");
  mkdirSync(path.join(workspace, "packages", "one"), { recursive: true });
  writeFileSync(path.join(above, "work", "beside.txt"), "still here");
  for (const directory of [path.join(above, "work"), workspace, path.join(workspace, "packages"), path.join(workspace, "packages", "one")]) chmodSync(directory, 0o775);
  writeFileSync(path.join(workspace, "packages", "data.json"), "{}");
  chmodSync(path.join(workspace, "packages", "data.json"), 0o664);
  writeFileSync(path.join(workspace, "packages", "tool.sh"), "#!/bin/sh\n");
  chmodSync(path.join(workspace, "packages", "tool.sh"), 0o775);
  const probe = `
    for (const directory of ["..", ".", "packages", "packages/one", "packages/data.json", "packages/tool.sh"]) console.log((require("node:fs").statSync(directory).mode & 0o777).toString(8));
    console.log(require("node:fs").readFileSync("../beside.txt", "utf8"));
    require("node:fs").writeFileSync("made.txt", "kept");`;
  const result = spawnSync("unshare", [...foreign, "bash", script, process.execPath, "-e", probe], { cwd: workspace, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.stdout, "755\n755\n755\n755\n644\n755\nstill here\n", result.stderr);
  assert.equal(statSync(path.join(workspace, "made.txt")).size, 4);
  assert.equal(statSync(path.join(above, "work")).mode & 0o777, 0o775, "folders outside the workspace keep their own mode");
});
