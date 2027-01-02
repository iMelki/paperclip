import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createTestRoot, removeTestRoot, sweepTestRoots } from "./vitest-temp-roots.mjs";

function parent(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "vitest-temp-roots-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("a finished invocation leaves nothing behind", (t) => {
  const directory = parent(t);
  const root = createTestRoot(directory, 1);
  assert.match(path.basename(root), new RegExp(`^pcvt-${process.pid}-1-`));
  mkdirSync(path.join(root, "t", "postgres"), { recursive: true });
  removeTestRoot(root);
  assert.deepEqual(readdirSync(directory), []);
});

test("a runner that exits early removes its open folders", (t) => {
  const directory = parent(t);
  const module = new URL("./vitest-temp-roots.mjs", import.meta.url).href;
  const script = `const { createTestRoot } = await import(${JSON.stringify(module)}); createTestRoot(process.argv[1], 1); createTestRoot(process.argv[1], 2); process.exit(3);`;
  assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", script, directory]).status, 3);
  assert.deepEqual(readdirSync(directory), []);
});

test("the sweep takes only old folders of runs that are gone", (t) => {
  const directory = parent(t);
  for (const name of ["pcvt-100-1-dead", "pcvt-200-1-live", "other-100-1-x"]) mkdirSync(path.join(directory, name));
  writeFileSync(path.join(directory, "pcvt-100-2-file"), "");
  const alive = (pid) => pid === 200;
  assert.deepEqual(sweepTestRoots(directory, { alive }), []);
  const later = Date.now() + 2 * 60 * 60 * 1000;
  assert.deepEqual(sweepTestRoots(directory, { alive, now: later, uid: -1 }), []);
  assert.deepEqual(sweepTestRoots(directory, { alive, now: later }), ["pcvt-100-1-dead"]);
  assert.ok(existsSync(path.join(directory, "pcvt-200-1-live")));
  assert.ok(existsSync(path.join(directory, "other-100-1-x")));
});
