import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../../workflows/runner-windows.yml", import.meta.url), "utf8");

function pathFilter(event) {
  const block = workflow.split(`\n  ${event}:\n`)[1]?.split(/\n  \S/)[0];
  assert.ok(block, `${event} trigger is missing`);
  return [...block.matchAll(/^\s+- (\S+)$/gm)].map(match => match[1]);
}

test("the Windows Runner lane runs on pull requests and master for every Runner input", () => {
  const pullRequest = pathFilter("pull_request");
  const push = pathFilter("push");
  assert.deepEqual(push, pullRequest);
  assert.match(workflow, /push:\s*\n\s*branches: \[master\]/);
  for (const path of [
    ".github/workflows/runner-windows.yml",
    "packages/paperclip-runner/rust-toolchain.toml",
    "packages/paperclip-runner/runner/**",
    "packages/paperclip-runner/protocol/**",
  ]) assert.ok(pullRequest.includes(path), `missing path filter ${path}`);
});

test("the Windows Runner lane skips only exact named tests", () => {
  const skipped = [...workflow.matchAll(/--skip (\S+)/g)].map(match => match[1]);
  assert.deepEqual(skipped, ["acpx_provider_backend::tests::binds_sidecar_paths_arguments_and_contents_to_the_runner_profile"]);
  assert.match(workflow, /--exact --skip /);
});
