import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../../workflows/cloud-readiness.yml", import.meta.url), "utf8");

test("retirement preserves exact-source verification without issuing legacy deployment readiness", () => {
  assert.match(workflow, /push:\s*\n\s*branches: \[master\]/);
  assert.match(workflow, /uses: \.\/\.github\/workflows\/release-verify.yml\s+with:\s+ref: \$\{\{ github.sha \}\}/);
  const proof = workflow.split("  source_verified:")[1];
  assert.ok(proof);
  assert.match(proof, /name: Cloud source verified v1/);
  assert.match(proof, /needs: \[admission, verify\]/);
  assert.match(proof, /github\.repository == 'paperclipai\/paperclip'/);
  assert.match(proof, /github\.repository_id == '1170821064'/);
  assert.match(proof, /github\.ref == 'refs\/heads\/master'/);
  assert.match(proof, /needs\.verify\.result == 'success' \|\|\s*\(needs\.verify\.result == 'skipped' &&\s*github\.event_name == 'push' &&\s*needs\.admission\.outputs\.merge_group_verified == 'true'\)/);
  assert.match(proof, /run: node scripts\/cloud-merge-group-receipt\.mjs --require/);
  assert.doesNotMatch(proof, /^\s*(?:if:.*always\(|continue-on-error:)/m);
  assert.doesNotMatch(workflow, /Cloud deployable v1|docker-cloud.yml|cloud-readiness.mjs|^  (image|artifacts|ready):/m);
  assert.doesNotMatch(workflow, /packages: write|secrets: inherit|id-token: write|actions: write|checks: write|uses: .*@v\d\b/);
  assert.equal(existsSync(new URL("../../workflows/docker-cloud.yml", import.meta.url)), false);
});
