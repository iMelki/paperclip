import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dependencyReviews } from "./reviewed-test-dependencies.mjs";

const installed = realpathSync(fileURLToPath(new URL("../../server/node_modules/drizzle-orm", import.meta.url)));
const entries = ["index.js", "pg-core/index.js"];

test("the installed drizzle-orm is the reviewed one", () => {
  const { version } = JSON.parse(readFileSync(path.join(installed, "package.json"), "utf8"));
  const review = dependencyReviews();
  for (const entry of entries) {
    assert.equal(review(path.join(installed, entry), `drizzle-orm/${entry}`), true, `drizzle-orm ${version} ${entry} changed since its review: compare it with the reviewed version first`);
  }
});

test("one changed file takes the approval of both entries away", (t) => {
  const copy = realpathSync(mkdtempSync(path.join(tmpdir(), "reviewed-dependency-")));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(installed, copy, { recursive: true, filter: (source) => !/\.(map|cjs|cts|ts)$/.test(source) && path.basename(source) !== "node_modules" });
  for (const entry of entries) assert.equal(dependencyReviews()(path.join(copy, entry), `drizzle-orm/${entry}`), true);
  const shared = path.join(copy, "entity.js");
  writeFileSync(shared, `${readFileSync(shared, "utf8")}\nexport const added = 1;\n`);
  for (const entry of entries) assert.equal(dependencyReviews()(path.join(copy, entry), `drizzle-orm/${entry}`), false);
});
