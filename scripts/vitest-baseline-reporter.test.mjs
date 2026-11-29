import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { createEphemeralDir } from "./lib/ephemeral-scratch.mjs";
import BaselineSidecarReporter from "./vitest-baseline-reporter.mjs";

function withSidecarTarget(run) {
  const scratch = createEphemeralDir({ owner: "claude", purpose: "sidecar" });
  const target = path.join(scratch, "side.json");
  const previous = process.env.PAPERCLIP_VITEST_SIDECAR_FILE;
  process.env.PAPERCLIP_VITEST_SIDECAR_FILE = target;
  try {
    run(target);
  } finally {
    if (previous === undefined) delete process.env.PAPERCLIP_VITEST_SIDECAR_FILE;
    else process.env.PAPERCLIP_VITEST_SIDECAR_FILE = previous;
  }
}

test("the sidecar reporter records suite errors, unhandled errors and the end reason", () => {
  withSidecarTarget((target) => {
    const file = {
      type: "suite", name: "f.test.ts", filepath: "/repo/f.test.ts", result: { errors: [{ name: "Error", message: "file hook" }] },
      tasks: [{ type: "suite", name: "d", result: { errors: [{ message: "describe hook" }] }, tasks: [{ type: "test", name: "t" }] }],
    };
    new BaselineSidecarReporter().onTestRunEnd([{ task: file }], [new Error("leak")], "failed");
    const out = JSON.parse(readFileSync(target, "utf8"));
    assert.equal(out.unhandledErrorCount, 1);
    assert.equal(out.reason, "failed");
    assert.deepEqual(out.suiteErrors.map((e) => [e.suitePath.join("/"), e.message]), [["", "Error: file hook"], ["d", "describe hook"]]);
  });
});

test("the sidecar reporter writes nothing when no target file is configured", () => {
  const previous = process.env.PAPERCLIP_VITEST_SIDECAR_FILE;
  delete process.env.PAPERCLIP_VITEST_SIDECAR_FILE;
  try {
    assert.doesNotThrow(() => new BaselineSidecarReporter().onTestRunEnd([], [], "passed"));
  } finally {
    if (previous !== undefined) process.env.PAPERCLIP_VITEST_SIDECAR_FILE = previous;
  }
});
