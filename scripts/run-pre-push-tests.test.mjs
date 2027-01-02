import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { createEphemeralDir } from "./lib/ephemeral-scratch.mjs";
import { fileURLToPath } from "node:url";

import {
  PrePushIntegrityError,
  TEST_CHILD_MAX_BUFFER,
  TEST_CHILD_TIMEOUT_CEILING_MS,
  TEST_CHILD_TIMEOUT_MS,
  TEST_PLAN_BUDGET_MS,
  TEST_STEP_MIN_START_MS,
  UPSTREAM_MIRROR_REF,
  UPSTREAM_MIRROR_SOURCE_URL,
  assertAdvertisedDevAncestor,
  assertPushMatchesWorkingTree,
  excludeExactUpstreamMirror,
  executeTestPlan,
  listChangedWorkflowFiles,
  parsePushUpdates,
  planStepTimeout,
  readHeadTrackedFiles,
  resolveOutgoingChangedFiles,
  runGit,
  vitestChildTimeout,
} from "./run-pre-push-tests.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const ZERO = "0".repeat(40);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runnerScript = path.join(repoRoot, "scripts", "run-pre-push-tests.mjs");

function runScratchGit(scratchRoot, args) {
  const result = spawnSync("git", args, {
    cwd: scratchRoot,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: 15000,
    maxBuffer: 1024 * 1024,
    killSignal: "SIGKILL",
  });
  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

test("parses the real four-field pre-push protocol and rejects empty or malformed input", () => {
  assert.deepEqual(
    parsePushUpdates(`refs/heads/topic ${A} refs/heads/topic ${ZERO}\n`),
    [{
      localRef: "refs/heads/topic",
      localOid: A,
      remoteRef: "refs/heads/topic",
      remoteOid: ZERO,
      deletion: false,
      creation: true,
    }],
  );
  assert.deepEqual(
    parsePushUpdates(`HEAD ${A} refs/heads/topic ${ZERO}\n`),
    [{
      localRef: "HEAD",
      localOid: A,
      remoteRef: "refs/heads/topic",
      remoteOid: ZERO,
      deletion: false,
      creation: true,
    }],
  );
  assert.throws(() => parsePushUpdates(""), /no pre-push ref updates/);
  assert.throws(
    () => parsePushUpdates(`refs/heads/topic ${A} refs/heads/topic\n`),
    /must contain four fields/,
  );
  assert.deepEqual(
    parsePushUpdates(`(delete) ${ZERO} refs/heads/old ${A}\n`),
    [{
      localRef: "(delete)",
      localOid: ZERO,
      remoteRef: "refs/heads/old",
      remoteOid: A,
      deletion: true,
      creation: false,
    }],
  );
  assert.throws(
    () => parsePushUpdates(`refs/heads/old ${ZERO} refs/heads/old ${A}\n`),
    /invalid local ref/,
  );
});

test("accepts a push whose local side is the full commit id equal to the line's local oid", () => {
  assert.deepEqual(
    parsePushUpdates(`${A} ${A} refs/heads/topic ${ZERO}\n`),
    [{
      localRef: A,
      localOid: A,
      remoteRef: "refs/heads/topic",
      remoteOid: ZERO,
      deletion: false,
      creation: true,
    }],
  );
  const sha256 = "d".repeat(64);
  assert.equal(parsePushUpdates(`${sha256} ${sha256} refs/heads/topic ${A}\n`)[0].localRef, sha256);
});

test("still refuses a local ref that is a different, short or arbitrary string", () => {
  // A full object id that is not the line's own local oid.
  assert.throws(() => parsePushUpdates(`${B} ${A} refs/heads/topic ${ZERO}\n`), /invalid local ref/);
  // An abbreviated id, even when it is a prefix of the local oid.
  assert.throws(
    () => parsePushUpdates(`${A.slice(0, 7)} ${A} refs/heads/topic ${ZERO}\n`),
    /invalid local ref/,
  );
  // Arbitrary text and a path-like string that is not under refs/.
  assert.throws(() => parsePushUpdates(`topic ${A} refs/heads/topic ${ZERO}\n`), /invalid local ref/);
  assert.throws(() => parsePushUpdates(`heads/topic ${A} refs/heads/topic ${ZERO}\n`), /invalid local ref/);
  // Same characters in a different case do not count as equal.
  assert.throws(
    () => parsePushUpdates(`${"A".repeat(40)} ${A} refs/heads/topic ${ZERO}\n`),
    /invalid local ref/,
  );
  // The deletion line still needs the literal (delete) marker, not an id.
  assert.throws(() => parsePushUpdates(`${ZERO} ${ZERO} refs/heads/old ${A}\n`), /invalid local ref/);
});

test("an existing topic ref that fast-forwards uses its remote tip as its exact test baseline", () => {
  const calls = [];
  const git = (_repoRoot, args) => {
    calls.push(args);
    if (args[0] === "remote") return "git@example.test:paperclip.git\n";
    if (args[0] === "ls-remote") return `${C}\trefs/heads/dev\n`;
    if (args[0] === "merge-base") return "";
    return Buffer.from("server/src/a.ts\0server/src/a.test.ts\0");
  };
  const changed = resolveOutgoingChangedFiles({
    repoRoot: "C:/repo",
    remoteName: "origin",
    remoteLocation: "git@example.test:paperclip.git",
    updates: parsePushUpdates(`refs/heads/topic ${B} refs/heads/topic ${A}\n`),
    git,
  });
  assert.deepEqual(changed, ["server/src/a.test.ts", "server/src/a.ts"]);
  assert.deepEqual(calls, [
    ["remote", "get-url", "--push", "--all", "origin"],
    [
      "ls-remote", "--refs", "--heads", "--exit-code", "--",
      "git@example.test:paperclip.git", "refs/heads/dev",
    ],
    ["merge-base", "--is-ancestor", C, B],
    ["cat-file", "-e", `${A}^{commit}`],
    ["merge-base", "--is-ancestor", A, B],
    ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACDMRTUXB", A, B, "--"],
  ]);
});

function baselineGit({ remoteTipResolves = true, remoteTipIsAncestor = true, calls = [] } = {}) {
  return (_repoRoot, args) => {
    calls.push(args);
    if (args[0] === "remote") return "git@example.test:paperclip.git\n";
    if (args[0] === "ls-remote") return `${C}\trefs/heads/dev\n`;
    if (args[0] === "cat-file") {
      if (!remoteTipResolves) throw new PrePushIntegrityError("git cat-file failed with exit 128", { exitCode: 128 });
      return "";
    }
    if (args[0] === "merge-base") {
      if (args[2] === A && !remoteTipIsAncestor) {
        throw new PrePushIntegrityError("git merge-base failed with exit 1", { exitCode: 1 });
      }
      return "";
    }
    if (args[0] === "diff") return Buffer.from("server/src/a.ts\0");
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
}

function diffBaseline(calls) {
  const diff = calls.find((args) => args[0] === "diff");
  return diff?.[5];
}

test("an existing-branch ancestor update selects tests from remoteSha..HEAD", () => {
  const calls = [];
  const changed = resolveOutgoingChangedFiles({
    repoRoot: "C:/repo",
    remoteName: "origin",
    remoteLocation: "git@example.test:paperclip.git",
    updates: parsePushUpdates(`refs/heads/sync/upstream-2026-12-24 ${B} refs/heads/sync/upstream-2026-12-24 ${A}\n`),
    git: baselineGit({ calls }),
  });
  assert.deepEqual(changed, ["server/src/a.ts"]);
  assert.equal(diffBaseline(calls), A);
});

test("a new branch falls back to the advertised dev baseline", () => {
  const calls = [];
  resolveOutgoingChangedFiles({
    repoRoot: "C:/repo",
    remoteName: "origin",
    remoteLocation: "git@example.test:paperclip.git",
    updates: parsePushUpdates(`refs/heads/topic ${B} refs/heads/topic ${ZERO}\n`),
    git: baselineGit({ calls }),
  });
  assert.equal(diffBaseline(calls), C);
  assert.equal(calls.some((args) => args[0] === "cat-file"), false);
});

test("a non-ancestor remote tip falls back to the advertised dev baseline", () => {
  const calls = [];
  resolveOutgoingChangedFiles({
    repoRoot: "C:/repo",
    remoteName: "origin",
    remoteLocation: "git@example.test:paperclip.git",
    updates: parsePushUpdates(`refs/heads/topic ${B} refs/heads/topic ${A}\n`),
    git: baselineGit({ calls, remoteTipIsAncestor: false }),
  });
  assert.equal(diffBaseline(calls), C);
});

test("an unresolved remote tip falls back to the advertised dev baseline", () => {
  const calls = [];
  resolveOutgoingChangedFiles({
    repoRoot: "C:/repo",
    remoteName: "origin",
    remoteLocation: "git@example.test:paperclip.git",
    updates: parsePushUpdates(`refs/heads/topic ${B} refs/heads/topic ${A}\n`),
    git: baselineGit({ calls, remoteTipResolves: false }),
  });
  assert.equal(diffBaseline(calls), C);
});

test("a real Git rename reports both deleted and added paths", () => {
  const createdRoot = createEphemeralDir({ owner: "paperclip", purpose: "renametest" });
  const scratchRoot = realpathSync(createdRoot);
  try {
    runScratchGit(scratchRoot, ["init"]);
    runScratchGit(scratchRoot, ["config", "user.name", "iMelki"]);
    runScratchGit(scratchRoot, ["config", "user.email", "iMelki@users.noreply.github.com"]);
    mkdirSync(path.join(scratchRoot, "server", "src"), { recursive: true });
    writeFileSync(path.join(scratchRoot, "server", "src", "old.ts"), "export const value = 1;\n");
    runScratchGit(scratchRoot, ["add", "server/src/old.ts"]);
    runScratchGit(scratchRoot, ["commit", "-m", "test: add old path"]);
    const baseOid = runScratchGit(scratchRoot, ["rev-parse", "HEAD"]);
    renameSync(
      path.join(scratchRoot, "server", "src", "old.ts"),
      path.join(scratchRoot, "server", "src", "new.ts"),
    );
    runScratchGit(scratchRoot, ["add", "server/src/old.ts", "server/src/new.ts"]);
    runScratchGit(scratchRoot, ["commit", "-m", "test: rename source path"]);
    const headOid = runScratchGit(scratchRoot, ["rev-parse", "HEAD"]);
    runScratchGit(scratchRoot, ["remote", "add", "origin", "https://example.test/paperclip.git"]);

    const changed = resolveOutgoingChangedFiles({
      repoRoot: scratchRoot,
      remoteName: "origin",
      remoteLocation: "https://example.test/paperclip.git",
      updates: parsePushUpdates(
        `refs/heads/topic ${headOid} refs/heads/topic ${baseOid}\n`,
      ),
      git: (root, args, options) => args[0] === "ls-remote"
        ? `${baseOid}\trefs/heads/dev\n`
        : runGit(root, args, options),
    });
    assert.deepEqual(changed, ["server/src/new.ts", "server/src/old.ts"]);
  } finally {
    // Preserve the fixture for the existing scratch custodian.
  }
});

test("a new branch uses the authoritative remote dev object as its exact base", () => {
  const calls = [];
  const git = (_repoRoot, args) => {
    calls.push(args);
    if (args[0] === "remote") return "git@example.test:paperclip.git\n";
    if (args[0] === "ls-remote") return `${A}\trefs/heads/dev\n`;
    if (args[0] === "merge-base") return "";
    if (args[0] === "diff") return Buffer.from("server/src/b.ts\0server/src/a.ts\0");
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  const changed = resolveOutgoingChangedFiles({
    repoRoot: "C:/repo",
    remoteName: "origin",
    remoteLocation: "git@example.test:paperclip.git",
    updates: parsePushUpdates(`refs/heads/topic ${C} refs/heads/topic ${ZERO}\n`),
    git,
  });
  assert.deepEqual(changed, ["server/src/a.ts", "server/src/b.ts"]);
  assert.deepEqual(calls[0], ["remote", "get-url", "--push", "--all", "origin"]);
  assert.deepEqual(calls[1], [
    "ls-remote", "--refs", "--heads", "--exit-code", "--",
    "git@example.test:paperclip.git", "refs/heads/dev",
  ]);
  assert.deepEqual(calls[2], ["merge-base", "--is-ancestor", A, C]);
  assert.deepEqual(calls[3], [
    "diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACDMRTUXB", A, C, "--",
  ]);
});

test("pushed-ref ancestry distinguishes divergence from Git execution failure", () => {
  assert.throws(
    () => assertAdvertisedDevAncestor({
      repoRoot: "C:/repo",
      remoteDevOid: A,
      localOid: C,
      remoteRef: "refs/heads/new",
      git: () => { throw new PrePushIntegrityError("git merge-base failed with exit 1", { exitCode: 1 }); },
    }),
    /pushed ref refs\/heads\/new must contain advertised refs\/heads\/dev object/,
  );
  const original = new PrePushIntegrityError("git merge-base failed with exit 128", { exitCode: 128 });
  assert.throws(
    () => assertAdvertisedDevAncestor({
      repoRoot: "C:/repo",
      remoteDevOid: A,
      localOid: C,
      remoteRef: "refs/heads/new",
      git: () => { throw original; },
    }),
    (error) => error === original,
  );
});

test("only the exact upstream-mirror ref may omit the advertised dev object", () => {
  const git = (_root, args) => {
    if (args[0] === "ls-remote") return `${C}\trefs/heads/master\n`;
    throw new PrePushIntegrityError("git merge-base failed with exit 1", { exitCode: 1 });
  };
  const assertRef = (remoteRef) => assertAdvertisedDevAncestor({
    repoRoot: "C:/repo", remoteDevOid: A, localOid: C, remoteRef, git,
  });
  assert.equal(UPSTREAM_MIRROR_REF, "refs/heads/upstream-mirror");
  assert.doesNotThrow(() => assertRef("refs/heads/upstream-mirror"));
  const others = [
    "refs/heads/dev", "refs/heads/master", "refs/heads/topic",
    "refs/heads/upstream-mirror-2", "refs/heads/upstream-mirror/topic",
    "refs/heads/agent/upstream-mirror", "refs/heads/Upstream-Mirror",
    "refs/tags/upstream-mirror", "upstream-mirror",
  ];
  for (const remoteRef of others) {
    assert.throws(() => assertRef(remoteRef), /must contain advertised refs\/heads\/dev object/, remoteRef);
    const update = { localOid: C, remoteRef, remoteOid: ZERO, creation: true, deletion: false };
    assert.deepEqual(
      excludeExactUpstreamMirror({ repoRoot: "C:/repo", updates: [update], git }),
      [update],
      `${remoteRef} must keep its local test plan`,
    );
  }
});

test("upstream-mirror is refused unless it is exactly what upstream advertises", () => {
  const calls = [];
  const build = (advertisement) => (_root, args) => {
    calls.push(args);
    return advertisement;
  };
  const mirror = { localOid: C, remoteRef: UPSTREAM_MIRROR_REF, remoteOid: A, creation: false, deletion: false };
  const topic = { ...mirror, remoteRef: "refs/heads/topic" };
  const exact = build(`${C}\trefs/heads/master\n`);
  assert.deepEqual(
    excludeExactUpstreamMirror({ repoRoot: "C:/repo", updates: [mirror, topic], git: exact }),
    [topic],
  );
  assert.deepEqual(calls, [[
    "ls-remote", "--refs", "--heads", "--exit-code", "--",
    UPSTREAM_MIRROR_SOURCE_URL, "refs/heads/master",
  ]]);
  assert.equal(UPSTREAM_MIRROR_SOURCE_URL, "https://github.com/paperclipai/paperclip.git");
  for (const [advertisement, message] of [
    [`${B}\trefs/heads/master\n`, /accepts only an exact copy of upstream/],
    ["", /did not advertise exactly one/],
    [`${C}\trefs/heads/other\n`, /did not advertise exactly one/],
    [`${C}\trefs/heads/master\n${B}\trefs/heads/master\n`, /did not advertise exactly one/],
  ]) {
    assert.throws(
      () => excludeExactUpstreamMirror({ repoRoot: "C:/repo", updates: [mirror], git: build(advertisement) }),
      message,
    );
    assert.throws(
      () => assertAdvertisedDevAncestor({
        repoRoot: "C:/repo", remoteDevOid: A, localOid: C, remoteRef: UPSTREAM_MIRROR_REF, git: build(advertisement),
      }),
      message,
    );
  }
  const offline = new PrePushIntegrityError("git ls-remote failed with exit 128", { exitCode: 128 });
  assert.throws(
    () => excludeExactUpstreamMirror({
      repoRoot: "C:/repo", updates: [mirror], git: () => { throw offline; },
    }),
    (error) => error === offline,
  );
});

test("Git subprocesses fail closed within finite timeout and buffer bounds", () => {
  let observed;
  const output = runGit("C:/repo", ["ls-remote", "origin"], {
    spawn: (command, args, options) => {
      observed = { command, args, options };
      return { status: 0, stdout: "ok\n" };
    },
  });
  assert.equal(output, "ok\n");
  assert.equal(observed.command, "git");
  assert.deepEqual(observed.args, ["ls-remote", "origin"]);
  assert.equal(observed.options.timeout, 120_000);
  assert.equal(observed.options.killSignal, "SIGKILL");
  assert.equal(observed.options.maxBuffer, 64 * 1024 * 1024);
  assert.throws(
    () => runGit("C:/repo", ["status", "--porcelain"], {
      spawn: () => ({
        error: Object.assign(new Error("operation timed out"), { code: "ETIMEDOUT" }),
      }),
    }),
    /could not start git status: operation timed out/,
  );
  assert.throws(
    () => runGit("C:/repo", ["ls-tree", "-r", "HEAD"], {
      spawn: () => ({
        error: Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ENOBUFS" }),
      }),
    }),
    /could not start git ls-tree: stdout maxBuffer length exceeded/,
  );
});

test("explicit dry-run paths can bind selection to the current HEAD tree", () => {
  const calls = [];
  const trackedFiles = readHeadTrackedFiles({
    repoRoot: "C:/repo",
    git: (_repoRoot, args) => {
      calls.push(args);
      if (args[0] === "rev-parse") return `${B}\n`;
      return Buffer.from("CHANGELOG.md\0server/src/probe.test.ts\0");
    },
  });
  assert.deepEqual([...trackedFiles], ["CHANGELOG.md", "server/src/probe.test.ts"]);
  assert.deepEqual(calls, [
    ["rev-parse", "--verify", "HEAD"],
    ["ls-tree", "-r", "-z", "--name-only", B],
  ]);
});

test("planner CLI rejects an option-shaped required value before reading Git state", () => {
  const result = spawnSync(process.execPath, [runnerScript, "--repo-root", "--dry-run"], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    windowsHide: true,
    shell: false,
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--repo-root requires a value/);
});

test("the changed-file dry-run CLI reads current HEAD tracking data", () => {
  const result = spawnSync(
    process.execPath,
    [
      runnerScript,
      "--dry-run",
      "--repo-root",
      repoRoot,
      "--changed-file",
      "scripts/run-pre-push-tests.test.mjs",
    ],
    { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false },
  );
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan.selection.nodeTestFiles, ["scripts/run-pre-push-tests.test.mjs"]);
  assert.deepEqual(plan.selection.selectionErrors, []);
});

test("rejects unsafe remote identity and permits an update with no tree changes", () => {
  const updates = parsePushUpdates(`refs/heads/topic ${B} refs/heads/topic ${A}\n`);
  for (const remoteName of [undefined, null, {}, ""]) {
    assert.throws(
      () => resolveOutgoingChangedFiles({
        repoRoot: "C:/repo",
        remoteName,
        remoteLocation: "git@example.test:paperclip.git",
        updates,
      }),
      /unsafe or missing remote name/,
    );
  }
  assert.throws(
    () => resolveOutgoingChangedFiles({
      repoRoot: "C:/repo",
      remoteName: "../bad",
      remoteLocation: "git@example.test:paperclip.git",
      updates,
    }),
    PrePushIntegrityError,
  );
  assert.throws(
    () => resolveOutgoingChangedFiles({
      repoRoot: "C:/repo",
      remoteName: "--help",
      remoteLocation: "git@example.test:paperclip.git",
      updates,
    }),
    /unsafe or missing remote name/,
  );
  assert.deepEqual(
    resolveOutgoingChangedFiles({
      repoRoot: "C:/repo",
      remoteName: "origin",
      remoteLocation: "git@example.test:paperclip.git",
      updates,
      git: (_root, args) => {
        if (args[0] === "remote") return "git@example.test:paperclip.git\n";
        if (args[0] === "ls-remote") return `${A}\trefs/heads/dev\n`;
        return Buffer.alloc(0);
      },
    }),
    [],
  );
  assert.throws(
    () => resolveOutgoingChangedFiles({
      repoRoot: "C:/repo",
      remoteName: "origin",
      remoteLocation: "git@example.test:other.git",
      updates,
      git: (_root, args) => args[0] === "remote"
        ? "git@example.test:paperclip.git\n"
        : Buffer.alloc(0),
    }),
    /does not match a configured push URL/,
  );
});

test("content validation binds one clean update to the checked-out tracked HEAD", () => {
  const updates = parsePushUpdates(`refs/heads/topic ${B} refs/heads/topic ${A}\n`);
  const baseGit = (_repoRoot, args) => {
    if (args.includes("--verify")) return `${B}\n`;
    if (args.includes("--show-toplevel")) return "C:/repo\n";
    if (args[0] === "ls-files") {
      return Buffer.from("H server/src/a.ts\0H server/src/a.test.ts\0");
    }
    if (args[0] === "status") return Buffer.alloc(0);
    if (args[0] === "ls-tree") return Buffer.from("server/src/a.ts\0server/src/a.test.ts\0");
    throw new Error(`unexpected Git call: ${args.join(" ")}`);
  };
  const bound = assertPushMatchesWorkingTree({ repoRoot: "C:/repo", updates, git: baseGit });
  assert.equal(bound.headOid, B);
  assert.deepEqual([...bound.trackedFiles], ["server/src/a.ts", "server/src/a.test.ts"]);

  assert.throws(
    () => assertPushMatchesWorkingTree({
      repoRoot: "C:/repo",
      updates,
      git: (root, args) => args.includes("--verify") ? `${C}\n` : baseGit(root, args),
    }),
    /must be the current checked-out HEAD/,
  );
  assert.throws(
    () => assertPushMatchesWorkingTree({
      repoRoot: "C:/repo",
      updates,
      git: (root, args) => args[0] === "status" ? Buffer.from("?? untracked.test.ts\0") : baseGit(root, args),
    }),
    /worktree and index must be pristine/,
  );
  const second = parsePushUpdates(`refs/heads/other ${B} refs/heads/other ${A}\n`)[0];
  assert.throws(
    () => assertPushMatchesWorkingTree({ repoRoot: "C:/repo", updates: [...updates, second], git: baseGit }),
    /exactly one non-deletion ref update/,
  );
  assert.throws(
    () => assertPushMatchesWorkingTree({
      repoRoot: "C:/repo",
      updates,
      git: (root, args) => args[0] === "ls-files"
        ? Buffer.from("H server/src/a.ts\0S ui/src/hidden.test.ts\0")
        : baseGit(root, args),
    }),
    /hidden or non-normal index state: ui\/src\/hidden\.test\.ts/,
  );
});

test("deletion-only updates introduce no changed paths and need no working-tree binding", () => {
  const updates = parsePushUpdates(`(delete) ${ZERO} refs/heads/old ${A}\n`);
  assert.deepEqual(
    assertPushMatchesWorkingTree({ repoRoot: "C:/repo", updates, git: () => { throw new Error("unused"); } }),
    { headOid: null, trackedFiles: new Set() },
  );
  assert.deepEqual(resolveOutgoingChangedFiles({
    repoRoot: "C:/repo",
    remoteName: "origin",
    remoteLocation: "git@example.test:paperclip.git",
    updates,
    git: () => { throw new Error("unused"); },
  }), []);
});

function baseSelection(overrides = {}) {
  return {
    selectionErrors: [],
    hostedCiFiles: [],
    nodeTestFiles: [],
    vitestFiles: [],
    ...overrides,
  };
}

test("direct protected-branch pushes fail closed when hosted CI is required", () => {
  const errors = [];
  const status = executeTestPlan(
    {
      selection: baseSelection({ hostedCiFiles: [".github/workflows/pr.yml"] }),
      targetRefs: ["refs/heads/dev"],
    },
    { log: () => {}, error: (message) => errors.push(message) },
  );
  assert.equal(status, 2);
  assert.match(errors.join("\n"), /cannot be pushed directly to refs\/heads\/dev/);
});

test("an exact test child exit 19 is propagated and restored exit 0 passes", () => {
  const plan = {
    selection: baseSelection({ nodeTestFiles: ["scripts/probe.test.mjs"] }),
    targetRefs: ["refs/heads/topic"],
  };
  const failing = executeTestPlan(plan, {
    spawn: () => ({ status: 19 }),
    log: () => {},
    error: () => {},
  });
  assert.equal(failing, 19);

  const passing = executeTestPlan(plan, {
    spawn: () => ({ status: 0 }),
    log: () => {},
    error: () => {},
  });
  assert.equal(passing, 0);
});

test("Node suites run before exact Vitest suites with literal argv", () => {
  const calls = [];
  const status = executeTestPlan(
    {
      selection: baseSelection({
        nodeTestFiles: ["scripts/probe.test.mjs"],
        vitestFiles: ["server/src/probe.test.ts"],
      }),
      targetRefs: ["refs/heads/topic"],
    },
    {
      repoRoot: "C:/repo",
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return { status: 0 };
      },
      log: () => {},
      error: () => {},
    },
  );

  assert.equal(status, 0);
  assert.deepEqual(calls.map(({ args }) => args), [
    ["--test", "scripts/probe.test.mjs"],
    [path.join("C:/repo", "scripts/run-vitest-stable.mjs"), "--files", "server/src/probe.test.ts"],
  ]);
  assert.ok(calls.every(({ command }) => command === process.execPath));
  assert.ok(calls.every(({ options }) => options.shell === false));
  assert.ok(calls.every(({ options }) => options.windowsHide === true));
  assert.ok(calls.every(({ options }) => options.timeout === TEST_CHILD_TIMEOUT_MS));
  assert.ok(calls.every(({ options }) => options.maxBuffer === TEST_CHILD_MAX_BUFFER));
  assert.ok(calls.every(({ options }) => options.killSignal === "SIGKILL"));
  for (const { options } of calls) assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
});

for (const code of ["ENOENT", "ETIMEDOUT", "ENOBUFS"]) {
  test(`test child fails closed on ${code} and preserves both captured streams`, () => {
    const messages = [];
    const errors = [];
    const status = executeTestPlan({
      selection: baseSelection({ nodeTestFiles: ["scripts/probe.test.mjs"] }),
      targetRefs: ["refs/heads/topic"],
    }, {
      spawn: () => ({ status: null, stdout: "partial stdout", stderr: "partial stderr",
        error: Object.assign(new Error("synthetic child failure"), { code }) }),
      log: value => messages.push(value), error: value => errors.push(value),
    });
    assert.equal(status, 2);
    assert.ok(messages.includes("partial stdout"));
    assert.ok(errors.includes("partial stderr"));
    assert.match(errors.join("\n"), new RegExp(code));
  });
}

test("successful test child forwards stdout and stderr without changing its result", () => {
  const messages = []; const errors = [];
  const status = executeTestPlan({
    selection: baseSelection({ nodeTestFiles: ["scripts/probe.test.mjs"] }),
    targetRefs: ["refs/heads/topic"],
  }, {
    spawn: () => ({ status: 0, stdout: "passed output", stderr: "warning output" }),
    log: value => messages.push(value), error: value => errors.push(value),
  });
  assert.equal(status, 0);
  assert.ok(messages.includes("passed output"));
  assert.ok(errors.includes("warning output"));
});

test("workflow-only topic-branch plans run the local workflow lint and skip unit suites", () => {
  const calls = [];
  const logs = [];
  const status = executeTestPlan(
    {
      selection: baseSelection({
        changedFiles: [".github/workflows/docker.yml"],
        hostedCiFiles: [".github/workflows/docker.yml"],
      }),
      targetRefs: ["refs/heads/topic"],
    },
    {
      repoRoot: "C:/repo",
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return { status: 0 };
      },
      log: (message) => logs.push(message),
      error: () => {},
    },
  );
  assert.equal(status, 0);
  assert.deepEqual(calls.map(({ args }) => args), [
    [
      path.join("C:/repo", "scripts/lint-changed-workflows.mjs"),
      "--file",
      ".github/workflows/docker.yml",
    ],
  ]);
  assert.ok(calls.every(({ command }) => command === process.execPath));
  assert.ok(calls.every(({ options }) => options.shell === false));
  assert.match(logs.join("\n"), /No local unit suite was selected/);
});

test("a failed workflow lint rejects the topic-branch plan", () => {
  const status = executeTestPlan(
    {
      selection: baseSelection({
        hostedCiFiles: [".github/workflows/docker.yml"],
      }),
      targetRefs: ["refs/heads/topic"],
    },
    {
      repoRoot: "C:/repo",
      spawn: () => ({ status: 19 }),
      log: () => {},
      error: () => {},
    },
  );
  assert.equal(status, 19);
});

test("listChangedWorkflowFiles unions changed and hosted paths and ignores non-workflows", () => {
  assert.deepEqual(
    listChangedWorkflowFiles({
      changedFiles: [".github/workflows/docker.yml", "scripts/run-pre-push-tests.mjs"],
      hostedCiFiles: [".github/workflows/pr.yml", "pnpm-lock.yaml"],
    }),
    [".github/workflows/docker.yml", ".github/workflows/pr.yml"],
  );
  assert.deepEqual(listChangedWorkflowFiles(baseSelection()), []);
});

test("hook-shaped test children preserve caller Git metadata and use only their own scratch repository", () => {
  const root = realpathSync(createEphemeralDir({ owner: "paperclip", purpose: "hookenvtest" }));
  const sentinel = path.join(root, "caller");
  const foreign = path.join(root, "scratch");
  mkdirSync(sentinel);
  mkdirSync(foreign);
  runScratchGit(sentinel, ["init", "-q", "-b", "sentinel"]);
  runScratchGit(sentinel, ["config", "user.name", "Synthetic Sentinel"]);
  runScratchGit(sentinel, ["config", "user.email", "sentinel@example.invalid"]);
  writeFileSync(path.join(sentinel, "README.md"), "caller must remain unchanged\n");
  runScratchGit(sentinel, ["add", "README.md"]);
  runScratchGit(sentinel, ["commit", "-qm", "synthetic sentinel"]);
  const metadata = ["HEAD", "index", "config", "refs/heads/sentinel"];
  const before = metadata.map((name) => readFileSync(path.join(sentinel, ".git", name)));
  const poisoned = { GIT_DIR: path.join(sentinel, ".git"), GIT_COMMON_DIR: path.join(sentinel, ".git"),
    GIT_WORK_TREE: sentinel, GIT_INDEX_FILE: path.join(sentinel, ".git", "index"), GIT_PREFIX: "sentinel/",
    GIT_CONFIG_PARAMETERS: "'user.name'='Hook sentinel'", GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: "true" };
  const probe = path.join(root, "isolation.test.mjs");
  writeFileSync(probe, `import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const keys = ${JSON.stringify(Object.keys(poisoned))};
for (const key of keys) assert.equal(process.env[key], undefined, 'inherited hook context: ' + key);
const cwd = ${JSON.stringify(foreign)};
const git = (...args) => {
  const r = spawnSync('git', args, { cwd, encoding:'utf8', windowsHide:true, shell:false,
    stdio:['ignore','pipe','pipe'], timeout:15000, killSignal:'SIGKILL', maxBuffer:1048576 });
  assert.ifError(r.error); assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
};
git('init','-q'); git('config','user.name','Synthetic Child');
git('config','user.email','child@example.invalid');
writeFileSync(cwd + '/child.txt', 'synthetic only'); git('add','child.txt');
git('commit','-qm','isolated child');
assert.equal(git('rev-parse','--show-toplevel').replaceAll('\\\\','/').toLowerCase(), cwd.replaceAll('\\\\','/').toLowerCase());
`);
  const previous = Object.fromEntries(Object.keys(poisoned).map((key) => [key, process.env[key]]));
  const errors = [];
  let result;
  try {
    Object.assign(process.env, poisoned);
    result = executeTestPlan({ selection: baseSelection({ nodeTestFiles: [probe] }),
      targetRefs: ["refs/heads/topic"] }, { repoRoot, log: (message) => errors.push(message), error: (message) => errors.push(message),
      spawn: (command, args, options) => {
        // Nested node:test otherwise suppresses a new --test runner. Keep the
        // production Git environment intact; remove only this test marker.
        const childEnv = { ...(options.env ?? process.env) };
        delete childEnv.NODE_TEST_CONTEXT;
        return spawnSync(command, args, { ...options, env: childEnv });
      },
    });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  metadata.forEach((name, index) => assert.deepEqual(readFileSync(path.join(sentinel, ".git", name)), before[index], name));
  assert.equal(result, 0, errors.join("\n"));
  assert.equal(readFileSync(path.join(foreign, "child.txt"), "utf8"), "synthetic only");
});

test("failed Git environment enumeration refuses test execution", () => {
  let spawned = false;
  const errors = [];
  const status = executeTestPlan({ selection: baseSelection({ nodeTestFiles: ["probe.test.mjs"] }),
    targetRefs: ["refs/heads/topic"] }, {
    resolveGitEnv: () => { throw new Error("synthetic enumeration failure"); },
    spawn: () => { spawned = true; return { status: 0 }; }, log: () => {}, error: (message) => errors.push(message),
  });
  assert.equal(status, 2);
  assert.equal(spawned, false);
  assert.match(errors.join("\n"), /cannot isolate test Git environment: synthetic enumeration failure/);
});

test("the Vitest child timeout scales with the selected suites and never exceeds the ceiling", () => {
  const minutes = count => vitestChildTimeout(count).timeoutMs / 60000;
  assert.equal(minutes(5), 10);
  assert.equal(minutes(10), 10);
  assert.equal(minutes(11), 10.75);
  assert.equal(minutes(26), 22);
  assert.ok(vitestChildTimeout(26).timeoutMs > TEST_CHILD_TIMEOUT_MS);
  assert.equal(vitestChildTimeout(200).timeoutMs, TEST_CHILD_TIMEOUT_CEILING_MS);
  assert.equal(TEST_CHILD_TIMEOUT_CEILING_MS, 35 * 60 * 1000);
  assert.match(vitestChildTimeout(200).reason, /capped at the 35 min ceiling/);
  assert.equal(vitestChildTimeout(0).timeoutMs, TEST_CHILD_TIMEOUT_MS);
  assert.equal(vitestChildTimeout(Number.NaN).timeoutMs, TEST_CHILD_TIMEOUT_MS);
  assert.ok(vitestChildTimeout(1e9).timeoutMs <= TEST_CHILD_TIMEOUT_CEILING_MS);
});

test("a 26-suite plan gets the scaled timeout, prints it, and a child timeout still fails the push", () => {
  const logs = [];
  const errors = [];
  const timeouts = [];
  const vitestFiles = Array.from({ length: 26 }, (_v, index) => `server/src/probe-${index}.test.ts`);
  const status = executeTestPlan({
    selection: baseSelection({ vitestFiles }),
    targetRefs: ["refs/heads/topic"],
  }, {
    repoRoot: "C:/repo",
    spawn: (_command, _args, options) => {
      timeouts.push(options.timeout);
      return { status: null, stdout: "", stderr: "",
        error: Object.assign(new Error("synthetic timeout"), { code: "ETIMEDOUT" }) };
    },
    log: value => logs.push(value), error: value => errors.push(value),
  });
  assert.equal(status, 2);
  assert.deepEqual(timeouts, [vitestChildTimeout(26).timeoutMs]);
  assert.ok(timeouts[0] > TEST_CHILD_TIMEOUT_MS);
  assert.match(logs.join(" | "), /timeout for this step: 1320 s \(26 suites: 10 min base \+ 45 s x 16 suites above 10\)/);
  assert.match(errors.join(" | "), /did not complete \(ETIMEDOUT\)/);
});

test("the Vitest step cap reaches the ceiling exactly at 44 suites", () => {
  assert.equal(vitestChildTimeout(43).timeoutMs, 2085 * 1000);
  assert.doesNotMatch(vitestChildTimeout(43).reason, /capped/);
  assert.equal(vitestChildTimeout(44).timeoutMs, 2100 * 1000);
  assert.match(vitestChildTimeout(44).reason, /capped at the 35 min ceiling/);
  assert.match(vitestChildTimeout(1).reason, /^1 suite: /);
  assert.match(vitestChildTimeout(11).reason, /x 1 suite above 10/);
});

test("the plan budget stays below the hook host limit and a step needs a minimum time to start", () => {
  assert.ok(TEST_PLAN_BUDGET_MS <= 2560 * 1000 - 600 * 1000);
  assert.equal(planStepTimeout(600 * 1000, "cap", 0).timeoutMs, 600 * 1000);
  assert.equal(planStepTimeout(600 * 1000, "cap", TEST_PLAN_BUDGET_MS - 100 * 1000).timeoutMs, 100 * 1000);
  assert.equal(planStepTimeout(600 * 1000, "cap", TEST_PLAN_BUDGET_MS - TEST_STEP_MIN_START_MS).exhausted, false);
  assert.equal(planStepTimeout(600 * 1000, "cap", TEST_PLAN_BUDGET_MS - TEST_STEP_MIN_START_MS + 1).exhausted, true);
  assert.equal(planStepTimeout(600 * 1000, "cap", TEST_PLAN_BUDGET_MS * 2).exhausted, true);
});

function timedPlan({ vitestCount, stepDurationsMs }) {
  let clock = 0;
  const calls = [];
  const errors = [];
  const logs = [];
  const status = executeTestPlan({
    selection: baseSelection({
      changedFiles: [".github/workflows/docker.yml"],
      hostedCiFiles: [".github/workflows/docker.yml"],
      nodeTestFiles: ["scripts/probe.test.mjs"],
      vitestFiles: Array.from({ length: vitestCount }, (_v, index) => `server/src/probe-${index}.test.ts`),
    }),
    targetRefs: ["refs/heads/topic"],
  }, {
    repoRoot: "C:/repo",
    now: () => clock,
    spawn: (_command, args, options) => {
      calls.push({ args, timeout: options.timeout });
      clock += stepDurationsMs[calls.length - 1] ?? 0;
      return { status: 0 };
    },
    log: value => logs.push(value), error: value => errors.push(value),
  });
  return { status, calls, errors, logs };
}

test("a mixed plan gives the lint and Node steps 600 s and scales only the Vitest step", () => {
  const { status, calls } = timedPlan({ vitestCount: 26, stepDurationsMs: [1000, 1000, 1000] });
  assert.equal(status, 0);
  assert.deepEqual(calls.map(call => call.timeout), [600 * 1000, 600 * 1000, 1320 * 1000]);
});

test("the plan budget clamps later steps to the time that is left", () => {
  const { status, calls, logs } = timedPlan({ vitestCount: 44, stepDurationsMs: [600 * 1000, 600 * 1000, 0] });
  assert.equal(status, 0);
  assert.deepEqual(calls.map(call => call.timeout), [
    600 * 1000, 600 * 1000, TEST_PLAN_BUDGET_MS - 1200 * 1000,
  ]);
  assert.ok(calls[2].timeout < vitestChildTimeout(44).timeoutMs);
  assert.match(logs.join(" | "), /clamped to the 720 s left in the 32 min plan budget/);
});

test("an exhausted plan budget fails closed without starting the next step", () => {
  const { status, calls, errors } = timedPlan({ vitestCount: 26, stepDurationsMs: [100 * 1000, TEST_PLAN_BUDGET_MS - 100 * 1000 - 10 * 1000] });
  assert.equal(status, 2);
  assert.equal(calls.length, 2);
  assert.match(errors.join(" | "), /exact Vitest suites was not started: plan budget exhausted \(10 s left\)\. The push fails closed\./);
});
