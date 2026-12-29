import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
