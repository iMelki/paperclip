import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  assertSyncOperationsConfined,
  isHostAbsolutePath,
  prepareSandboxManagedRuntime,
  type SandboxManagedRuntimeClient,
  type SandboxSyncOperation,
} from "./sandbox-managed-runtime.js";
import { shellQuotePath } from "./shell-path.js";
import { resolveTestShellCommand } from "./test-shell.js";

const execFile = promisify(execFileCallback);

// GNU tar (first on PATH in a Git for Windows shell) reads "C:" in a Windows path as
// a remote host. --force-local makes it treat the path as a local file; bsdtar
// ignores TAR_OPTIONS, so Linux, macOS and the Windows tar are unchanged.
let savedTarOptions: string | undefined;
beforeAll(() => {
  if (process.platform !== "win32") return;
  savedTarOptions = process.env.TAR_OPTIONS;
  process.env.TAR_OPTIONS = [savedTarOptions, "--force-local"].filter(Boolean).join(" ");
});
afterAll(() => {
  if (process.platform !== "win32") return;
  if (savedTarOptions === undefined) delete process.env.TAR_OPTIONS;
  else process.env.TAR_OPTIONS = savedTarOptions;
});

// A bespoke `provision.postUploadCommand` runs in a POSIX shell, so it must
// quote and convert its paths exactly like the production default builder
// (`buildDefaultExtractRuntimeAssetCommand`) does. Interpolating raw values
// broke on Windows two ways: `C:` parsed as a separate word, and `tar` read the
// drive letter as its rsh `host:path` selector ("tar: Cannot connect to C:").
// shellQuotePath is a no-op for the POSIX paths a real sandbox supplies.
function buildTestExtractCommand(assetTarPath: string, assetDir: string): string {
  const dir = shellQuotePath(assetDir);
  const tarPath = shellQuotePath(assetTarPath);
  return `rm -rf ${dir} && mkdir -p ${dir} && tar -xf ${tarPath} -C ${dir} && rm -f ${tarPath}`;
}

function withNativeWindowsTar(command: string): string {
  if (process.platform !== "win32") return command;
  const tarCommand = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  // Git's shell prepends /usr/bin, whose GNU tar cannot recreate native Windows
  // symlinks from the PAX metadata emitted by System32 bsdtar. Override only tar
  // so find/rm/mkdir still resolve to Git's coreutils.
  return `tar() { ${shellQuotePath(tarCommand)} "$@"; }; ${command}`;
}

interface RecordingClient {
  client: SandboxManagedRuntimeClient;
  syncInOps: SandboxSyncOperation[][];
  syncOutOps: SandboxSyncOperation[][];
}

// A filesystem-backed client that additionally exposes native syncIn/syncOut,
// mirroring a provider that opted into the sync verbs and HONORS an operation's
// ordered `postUploadCommands` after its files land (PR-2 contract: execute or
// fail-closed, never silently ignore). The native transfer is a faithful copy
// honoring followSymlinks; single-file mappings stream verbatim.
function makeNativeClient(): RecordingClient {
  const syncInOps: SandboxSyncOperation[][] = [];
  const syncOutOps: SandboxSyncOperation[][] = [];

  const transferDirectory = async (
    sourcePath: string,
    targetPath: string,
    followSymlinks: boolean | undefined,
  ): Promise<number> => {
    await rm(targetPath, { recursive: true, force: true });
    await mkdir(targetPath, { recursive: true });
    // followSymlinks true dereferences to bytes (like tar -h); falsy preserves links.
    // `cp` is a POSIX coreutil that is not on PATH on Windows, so a bare spawn
    // raised ENOENT before any copy happened. fs.cp is the Node-native
    // equivalent and needs no external binary: `dereference` reproduces
    // `cp -RL`, while `verbatimSymlinks` + `preserveTimestamps` reproduce
    // `cp -a`. The two options are mutually exclusive — passing both throws
    // ERR_INCOMPATIBLE_OPTION_PAIR — hence the branch rather than one object.
    await cp(sourcePath, targetPath, {
      recursive: true,
      force: true,
      ...(followSymlinks
        ? { dereference: true }
        : { verbatimSymlinks: true, preserveTimestamps: true }),
    });
    const entries = await readdir(targetPath, { withFileTypes: true }).catch(() => []);
    return entries.length;
  };

  const applyOperations = async (operations: SandboxSyncOperation[]) => ({
    operations: await Promise.all(operations.map(async (operation) => {
      let filesTransferred = 0;
      for (const mapping of operation.files) {
        if (mapping.kind === "directory") {
          filesTransferred += await transferDirectory(mapping.sourcePath, mapping.targetPath, mapping.followSymlinks);
        } else {
          await mkdir(path.dirname(mapping.targetPath), { recursive: true });
          await writeFile(mapping.targetPath, await readFile(mapping.sourcePath));
          filesTransferred += 1;
        }
      }
      // Honor the operation's ordered post-upload commands (PR-2), fail-fast.
      for (const command of operation.postUploadCommands ?? []) {
        // `sh` is not on PATH on Windows, so a bare spawn raises ENOENT before the
        // command ever runs. resolveTestShellCommand finds the Git shell that can.
        await execFile(resolveTestShellCommand("sh"), ["-c", withNativeWindowsTar(command.command)], {
          maxBuffer: 32 * 1024 * 1024,
        });
      }
      return { operationId: operation.operationId, filesTransferred, bytesTransferred: 0 };
    })),
  });

  const client: SandboxManagedRuntimeClient = {
    makeDir: async (remotePath) => { await mkdir(remotePath, { recursive: true }); },
    writeFile: async (remotePath, bytes) => {
      await mkdir(path.dirname(remotePath), { recursive: true });
      await writeFile(remotePath, Buffer.from(bytes));
    },
    readFile: async (remotePath) => await readFile(remotePath),
    listFiles: async (remotePath) => {
      const entries = await readdir(remotePath, { withFileTypes: true }).catch(() => []);
      return entries.filter((e) => e.isFile()).map((e) => e.name).sort();
    },
    remove: async (remotePath) => { await rm(remotePath, { recursive: true, force: true }); },
    // Same `sh`-is-not-on-PATH hazard as the postUploadCommands loop above.
    run: async (command) => {
      await execFile(resolveTestShellCommand("sh"), ["-c", withNativeWindowsTar(command)], {
        maxBuffer: 32 * 1024 * 1024,
      });
    },
    syncIn: async (operations) => { syncInOps.push(operations); return applyOperations(operations); },
    syncOut: async (operations) => { syncOutOps.push(operations); return applyOperations(operations); },
  };

  return { client, syncInOps, syncOutOps };
}

describe("sandbox native file sync", () => {
  const cleanupDirs: string[] = [];
  afterEach(async () => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("syncs a selected repository subfolder without parent files, history, or ignored files", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-nested-workspace-"));
    cleanupDirs.push(rootDir);
    const repo = path.join(rootDir, "repo");
    const selectedDir = path.join(repo, "project");
    const remoteDir = path.join(rootDir, "remote");
    await mkdir(selectedDir, { recursive: true });
    await execFile("git", ["-C", repo, "init"]);
    await writeFile(path.join(repo, "outside.txt"), "outside boundary\n");
    await writeFile(path.join(repo, ".gitignore"), "project/private.txt\n");
    await writeFile(path.join(selectedDir, "draft.md"), "preserved draft\n");
    await execFile("git", ["-C", repo, "add", "."]);
    await execFile("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base"]);
    await writeFile(path.join(selectedDir, "private.txt"), "stay local\n");

    const { client } = makeNativeClient();
    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: remoteDir, timeoutMs: 30_000, apiKey: null },
      adapterKey: "test-adapter",
      client,
      workspaceLocalDir: selectedDir,
    });

    expect(await readFile(path.join(remoteDir, "draft.md"), "utf8")).toBe("preserved draft\n");
    for (const absent of [".git", "outside.txt", "project", "private.txt"]) {
      await expect(lstat(path.join(remoteDir, absent))).rejects.toMatchObject({ code: "ENOENT" });
    }
    await writeFile(path.join(remoteDir, "draft.md"), "continued draft\n");
    await prepared.restoreWorkspace();
    expect(await readFile(path.join(selectedDir, "draft.md"), "utf8")).toBe("continued draft\n");
    expect(await readFile(path.join(selectedDir, "private.txt"), "utf8")).toBe("stay local\n");
    expect(await readFile(path.join(repo, "outside.txt"), "utf8")).toBe("outside boundary\n");
  });

  it("prepares a runtime whose workspace directory does not exist without failing the ignore scan", async () => {
    // An env test staging only credential assets can hand the runtime a
    // workspace path that never existed on this host. A directory with no
    // files has nothing for ignore rules to govern, so the scan is skipped
    // rather than failed (git-ignore-scan-failed took down the whole
    // preparation in production).
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-absent-workspace-"));
    cleanupDirs.push(rootDir);
    const remoteDir = path.join(rootDir, "remote");

    const { client } = makeNativeClient();
    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: remoteDir, timeoutMs: 30_000, apiKey: null },
      adapterKey: "test-adapter",
      client,
      workspaceLocalDir: path.join(rootDir, "never-created"),
    });
    await prepared.restoreWorkspace();
  });

  it("fails preparation when the workspace cannot be read for a reason other than absence", async () => {
    // Only absence means "nothing to sync". A workspace that is there but
    // unreadable must not quietly become an empty remote workspace, so any
    // other access error still fails the preparation. A path whose parent is
    // a file gives a deterministic non-ENOENT error on every platform.
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-unreadable-workspace-"));
    cleanupDirs.push(rootDir);
    const notADirectory = path.join(rootDir, "a-file");
    await writeFile(notADirectory, "not a directory\n");

    const { client } = makeNativeClient();
    await expect(prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: path.join(rootDir, "remote"), timeoutMs: 30_000, apiKey: null },
      adapterKey: "test-adapter",
      client,
      workspaceLocalDir: path.join(notADirectory, "workspace"),
    })).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  it("prefers the native path for default-provision asset inbound and workspace outbound", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-sync-"));
    cleanupDirs.push(rootDir);
    const localWorkspaceDir = path.join(rootDir, "local-workspace");
    const remoteWorkspaceDir = path.join(rootDir, "remote-workspace");
    const localAssetsDir = path.join(rootDir, "local-assets");
    await mkdir(localWorkspaceDir, { recursive: true });
    await mkdir(localAssetsDir, { recursive: true });
    await writeFile(path.join(localWorkspaceDir, "README.md"), "local workspace\n", "utf8");
    await writeFile(path.join(localAssetsDir, "skill.md"), "skill body\n", "utf8");

    const { client, syncInOps, syncOutOps } = makeNativeClient();
    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: remoteWorkspaceDir, timeoutMs: 30_000, apiKey: null },
      adapterKey: "test-adapter",
      client,
      workspaceLocalDir: localWorkspaceDir,
      assets: [{ key: "skills", localDir: localAssetsDir }],
    });

    // Both the workspace and the default-provision asset stage through syncIn:
    // each uploads a single tar as a `file` mapping with an opaque operationId,
    // and the extract runs as the operation's ordered post-upload command.
    const inboundOps = syncInOps.flat();
    expect(inboundOps.length).toBe(2);
    const assetOp = inboundOps.find((op) =>
      op.files.some((mapping) => mapping.targetPath.endsWith("skills-upload.tar")),
    );
    expect(assetOp).toBeDefined();
    expect(assetOp!.operationId).toMatch(/^sync-op-\d+$/);
    expect(assetOp!.operationId).not.toContain("skills");
    expect(assetOp!.files).toHaveLength(1);
    expect(assetOp!.files[0]).toMatchObject({
      targetPath: path.posix.join(prepared.runtimeRootDir, "skills-upload.tar"),
      kind: "file",
    });
    // Default provision → a plain destroy-then-replace tar extract post-command.
    expect(assetOp!.postUploadCommands).toHaveLength(1);
    expect(assetOp!.postUploadCommands![0].command).toContain("tar -xf");
    expect(await readFile(path.join(prepared.assetDirs.skills, "skill.md"), "utf8")).toBe("skill body\n");

    // Mutate the sandbox workspace, then restore through the native outbound path.
    await writeFile(path.join(remoteWorkspaceDir, "README.md"), "remote workspace\n", "utf8");
    await writeFile(path.join(remoteWorkspaceDir, "new.txt"), "added\n", "utf8");
    await prepared.restoreWorkspace();

    const outboundOps = syncOutOps.flat();
    expect(outboundOps.length).toBe(1);
    expect(outboundOps[0].files[0]).toMatchObject({ sourcePath: remoteWorkspaceDir, kind: "directory" });
    expect(await readFile(path.join(localWorkspaceDir, "README.md"), "utf8")).toBe("remote workspace\n");
    expect(await readFile(path.join(localWorkspaceDir, "new.txt"), "utf8")).toBe("added\n");
  });

  it("stamps the run-specific timeout onto every delegated post-upload command", async () => {
    // The extract/wipe/merge commands are delegated to the provider through
    // `syncIn` as `postUploadCommands`. They MUST carry the run-specific timeout
    // (`spec.timeoutMs`) — the same limit the pre-syncIn code passed to
    // `client.run` — not the provider sync client's own default. When the two
    // differ, a command left without a `timeoutMs` outlives (or is killed under)
    // the wrong limit; here a distinctive `spec.timeoutMs` proves propagation.
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-timeout-"));
    cleanupDirs.push(rootDir);
    const localWorkspaceDir = path.join(rootDir, "local-workspace");
    const remoteWorkspaceDir = path.join(rootDir, "remote-workspace");
    const defaultAssetDir = path.join(rootDir, "default-asset");
    const customAssetDir = path.join(rootDir, "custom-asset");
    await mkdir(localWorkspaceDir, { recursive: true });
    await mkdir(defaultAssetDir, { recursive: true });
    await mkdir(customAssetDir, { recursive: true });
    await writeFile(path.join(localWorkspaceDir, "README.md"), "ws\n", "utf8");
    await writeFile(path.join(defaultAssetDir, "skill.md"), "skill\n", "utf8");
    await writeFile(path.join(customAssetDir, "cred.txt"), "secret\n", "utf8");

    const runTimeoutMs = 7_000;
    const { client, syncInOps } = makeNativeClient();
    await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: remoteWorkspaceDir, timeoutMs: runTimeoutMs, apiKey: null },
      adapterKey: "test-adapter",
      client,
      workspaceLocalDir: localWorkspaceDir,
      assets: [
        { key: "skills", localDir: defaultAssetDir },
        {
          key: "creds",
          localDir: customAssetDir,
          provision: { postUploadCommand: ({ assetTarPath, assetDir }) =>
            buildTestExtractCommand(assetTarPath, assetDir) },
        },
      ],
    });

    // Workspace extract + default-asset extract + custom-provision merge — every
    // delegated command across every operation carries the run timeout.
    const commands = syncInOps.flat().flatMap((op) => op.postUploadCommands ?? []);
    expect(commands.length).toBeGreaterThanOrEqual(3);
    for (const command of commands) {
      expect(command.timeoutMs).toBe(runTimeoutMs);
    }
  });

  it("routes a custom-provision asset through syncIn with its bespoke post-upload command (native)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-custom-"));
    cleanupDirs.push(rootDir);
    const localWorkspaceDir = path.join(rootDir, "local-workspace");
    const remoteWorkspaceDir = path.join(rootDir, "remote-workspace");
    const localAssetsDir = path.join(rootDir, "local-assets");
    await mkdir(localWorkspaceDir, { recursive: true });
    await mkdir(localAssetsDir, { recursive: true });
    await writeFile(path.join(localWorkspaceDir, "README.md"), "ws\n", "utf8");
    await writeFile(path.join(localAssetsDir, "cred.txt"), "secret\n", "utf8");

    const { client, syncInOps } = makeNativeClient();
    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: remoteWorkspaceDir, timeoutMs: 30_000, apiKey: null },
      adapterKey: "test-adapter",
      client,
      workspaceLocalDir: localWorkspaceDir,
      assets: [{
        key: "creds",
        localDir: localAssetsDir,
        // A bespoke post-upload command (e.g. a credential merge) rides syncIn as
        // the operation's ordered post-upload command — no native-diversion gate.
        provision: { postUploadCommand: ({ assetTarPath, assetDir }) =>
          buildTestExtractCommand(assetTarPath, assetDir) },
      }],
    });

    // The custom asset now rides syncIn (native uploadFiles), carrying its
    // bespoke command as the operation's ordered post-upload command.
    const credsOp = syncInOps.flat().find((op) =>
      op.files.some((mapping) => mapping.targetPath.endsWith("creds-upload.tar")),
    );
    expect(credsOp).toBeDefined();
    expect(credsOp!.files.every((mapping) => mapping.kind === "file")).toBe(true);
    expect(credsOp!.postUploadCommands).toHaveLength(1);
    expect(credsOp!.postUploadCommands![0].command).toContain("tar -xf");
    expect(await readFile(path.join(prepared.assetDirs.creds, "cred.txt"), "utf8")).toBe("secret\n");
  });

  it("stages each additional project into its own isolated dir via a native directory syncIn", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-additional-"));
    cleanupDirs.push(rootDir);
    const localWorkspaceDir = path.join(rootDir, "local-workspace");
    const remoteWorkspaceDir = path.join(rootDir, "remote-workspace");
    await mkdir(localWorkspaceDir, { recursive: true });
    await writeFile(path.join(localWorkspaceDir, "README.md"), "anchor\n", "utf8");

    // Three referenced projects, each with a distinctive file, staged as plain
    // read-only trees.
    const projects = [
      { projectId: "alpha", localDir: path.join(rootDir, "src-alpha"), file: "alpha.txt", body: "alpha body\n" },
      { projectId: "bravo", localDir: path.join(rootDir, "src-bravo"), file: "bravo.txt", body: "bravo body\n" },
      { projectId: "charlie", localDir: path.join(rootDir, "src-charlie"), file: "charlie.txt", body: "charlie body\n" },
    ];
    for (const project of projects) {
      await mkdir(project.localDir, { recursive: true });
      await writeFile(path.join(project.localDir, project.file), project.body, "utf8");
    }

    const { client, syncInOps } = makeNativeClient();
    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: remoteWorkspaceDir, timeoutMs: 30_000, apiKey: null },
      adapterKey: "test-adapter",
      client,
      workspaceLocalDir: localWorkspaceDir,
      additionalSources: projects.map((project) => ({
        localPath: project.localDir,
        projectId: project.projectId,
        ignoreResolution: { kind: "other" },
      })),
    });

    // Each project lands in its OWN `project-<projectId>` directory under the
    // runtime root, and its file materializes there.
    const projectDirs = projects.map((project) => {
      const dir = prepared.additionalSourceDirs[project.projectId];
      expect(dir).toBe(path.posix.join(prepared.runtimeRootDir, `project-${project.projectId}`));
      return dir;
    });
    for (const [index, project] of projects.entries()) {
      expect(await readFile(path.join(projectDirs[index], project.file), "utf8")).toBe(project.body);
    }

    // The target dirs are pairwise distinct and never nested inside one another.
    for (const outer of projectDirs) {
      for (const inner of projectDirs) {
        if (outer === inner) continue;
        expect(inner.startsWith(`${outer}/`)).toBe(false);
      }
    }

    // Each project rides its own `syncIn` operation as a single `directory`
    // mapping, source = the host checkout dir, target = the isolated project dir.
    const inboundOps = syncInOps.flat();
    for (const [index, project] of projects.entries()) {
      const op = inboundOps.find((candidate) =>
        candidate.files.some((mapping) => mapping.targetPath === projectDirs[index]),
      );
      expect(op).toBeDefined();
      expect(op!.operationId).toMatch(/^sync-op-\d+$/);
      expect(op!.operationId).not.toContain(project.projectId);
      expect(op!.files).toHaveLength(1);
      expect(op!.files[0]).toMatchObject({
        sourcePath: project.localDir,
        targetPath: projectDirs[index],
        kind: "directory",
      });
      // Plain read-only tree — no post-upload extract/wipe/merge command.
      expect(op!.postUploadCommands ?? []).toHaveLength(0);
    }
  });

  it("isolates one additional project's sync failure and stages the rest", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-additional-fail-"));
    cleanupDirs.push(rootDir);
    const localWorkspaceDir = path.join(rootDir, "local-workspace");
    const remoteWorkspaceDir = path.join(rootDir, "remote-workspace");
    const goodDir = path.join(rootDir, "src-good");
    await mkdir(localWorkspaceDir, { recursive: true });
    await mkdir(goodDir, { recursive: true });
    await writeFile(path.join(localWorkspaceDir, "README.md"), "anchor\n", "utf8");
    await writeFile(path.join(goodDir, "good.txt"), "good body\n", "utf8");

    // The middle source points at a directory that does not exist, so its native
    // transfer fails. Failure isolation must skip only it and stage the rest.
    const { client } = makeNativeClient();
    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: remoteWorkspaceDir, timeoutMs: 30_000, apiKey: null },
      adapterKey: "test-adapter",
      client,
      workspaceLocalDir: localWorkspaceDir,
      additionalSources: [
        { localPath: goodDir, projectId: "good-a", ignoreResolution: { kind: "other" } },
        { localPath: path.join(rootDir, "does-not-exist"), projectId: "broken", ignoreResolution: { kind: "other" } },
        { localPath: goodDir, projectId: "good-b", ignoreResolution: { kind: "other" } },
      ],
    });

    // Both healthy projects staged; the broken one is absent, not fatal.
    expect(Object.keys(prepared.additionalSourceDirs).sort()).toEqual(["good-a", "good-b"]);
    expect(prepared.additionalSourceDirs.broken).toBeUndefined();
    expect(await readFile(path.join(prepared.additionalSourceDirs["good-a"], "good.txt"), "utf8")).toBe("good body\n");
    expect(await readFile(path.join(prepared.additionalSourceDirs["good-b"], "good.txt"), "utf8")).toBe("good body\n");
  });

  // The anchor workspace of a real run is a host path, so a POSIX host is the real platform
  // here: the refusal half runs only off Windows, and the Windows half runs everywhere.
  describe("additional source host paths", () => {
    const stage = async (hostPlatform: NodeJS.Platform | undefined) => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-additional-hostpath-"));
      cleanupDirs.push(rootDir);
      const localWorkspaceDir = path.join(rootDir, "local-workspace");
      await mkdir(localWorkspaceDir, { recursive: true });
      await writeFile(path.join(localWorkspaceDir, "README.md"), "anchor\n", "utf8");
      const { client } = makeNativeClient();
      return prepareSandboxManagedRuntime({
        spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: path.join(rootDir, "remote"), timeoutMs: 30_000, apiKey: null },
        adapterKey: "test-adapter",
        client,
        workspaceLocalDir: localWorkspaceDir,
        hostPlatform,
        additionalSources: [
          { localPath: "C:\\proj", projectId: "drive", ignoreResolution: { kind: "other" } },
          { localPath: "\\\\srv\\share\\proj", projectId: "unc", ignoreResolution: { kind: "other" } },
        ],
      });
    };

    it.skipIf(process.platform === "win32")("refuses a drive-letter or UNC path on a POSIX host", async () => {
      const prepared = await stage(undefined);
      expect(prepared.additionalSourceDirs).toEqual({});
      expect(prepared.additionalSourceFailures.map((failure) => failure.projectId).sort()).toEqual(["drive", "unc"]);
      for (const failure of prepared.additionalSourceFailures) {
        expect(failure.error).toMatch(/not an absolute path/);
      }
    });

    it("accepts a drive-letter or UNC path as absolute on a Windows host", async () => {
      // Staging then fails for another reason (the paths do not exist), never on the absolute-path check.
      const prepared = await stage("win32");
      for (const failure of prepared.additionalSourceFailures) {
        expect(failure.error).not.toMatch(/not an absolute path/);
      }
    });

    it("decides absoluteness by the host platform", () => {
      for (const hostPath of ["C:\\proj", "C:/proj", "\\\\srv\\share\\proj"]) {
        expect(isHostAbsolutePath(hostPath, "win32")).toBe(true);
        expect(isHostAbsolutePath(hostPath, "linux")).toBe(false);
        expect(isHostAbsolutePath(hostPath, "darwin")).toBe(false);
      }
      expect(isHostAbsolutePath("/proj", "linux")).toBe(true);
      expect(isHostAbsolutePath("proj", "win32")).toBe(false);
    });
  });

  it("dereferences symlinks only when followSymlinks is true (native honors the flag)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-symlink-"));
    cleanupDirs.push(rootDir);
    const localWorkspaceDir = path.join(rootDir, "local-workspace");
    const remoteWorkspaceDir = path.join(rootDir, "remote-workspace");
    const assetsPreserve = path.join(rootDir, "assets-preserve");
    const assetsDeref = path.join(rootDir, "assets-deref");
    const target = path.join(rootDir, "target.md");
    await mkdir(localWorkspaceDir, { recursive: true });
    await mkdir(assetsPreserve, { recursive: true });
    await mkdir(assetsDeref, { recursive: true });
    await writeFile(path.join(localWorkspaceDir, "README.md"), "ws\n", "utf8");
    await writeFile(target, "link body\n", "utf8");
    await symlink(target, path.join(assetsPreserve, "link.md"));
    await symlink(target, path.join(assetsDeref, "link.md"));

    const { client } = makeNativeClient();
    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "s1", remoteCwd: remoteWorkspaceDir, timeoutMs: 30_000, apiKey: null },
      adapterKey: "test-adapter",
      client,
      workspaceLocalDir: localWorkspaceDir,
      assets: [
        { key: "preserve", localDir: assetsPreserve, followSymlinks: false },
        { key: "deref", localDir: assetsDeref, followSymlinks: true },
      ],
    });

    expect((await lstat(path.join(prepared.assetDirs.preserve, "link.md"))).isSymbolicLink()).toBe(true);
    const dereffed = await lstat(path.join(prepared.assetDirs.deref, "link.md"));
    expect(dereffed.isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(prepared.assetDirs.deref, "link.md"), "utf8")).toBe("link body\n");
  });
});

describe("assertSyncOperationsConfined", () => {
  const op = (targetPath: string, sourcePath = "/host/src"): SandboxSyncOperation[] => [
    { operationId: "sync-op-1", files: [{ sourcePath, targetPath, kind: "directory" }] },
  ];

  it("accepts targets within an allowed root", () => {
    expect(() => assertSyncOperationsConfined(op("/remote/ws/sub"), {
      sourceRoots: ["/host/src"], targetRoots: ["/remote/ws"],
    })).not.toThrow();
  });

  it("rejects a relative target", () => {
    expect(() => assertSyncOperationsConfined(op("relative/path"), {
      sourceRoots: ["/host/src"], targetRoots: ["/remote/ws"],
    })).toThrow(/confined absolute path/);
  });

  it("rejects a parent-traversal escape", () => {
    expect(() => assertSyncOperationsConfined(op("/remote/ws/../etc/passwd"), {
      sourceRoots: ["/host/src"], targetRoots: ["/remote/ws"],
    })).toThrow(/confined absolute path|escapes its confinement root/);
  });

  it("rejects an absolute target outside every root", () => {
    expect(() => assertSyncOperationsConfined(op("/etc/passwd"), {
      sourceRoots: ["/host/src"], targetRoots: ["/remote/ws"],
    })).toThrow(/escapes its confinement root/);
  });

  it("rejects a source outside every source root", () => {
    expect(() => assertSyncOperationsConfined(op("/remote/ws/ok", "/etc/shadow"), {
      sourceRoots: ["/host/src"], targetRoots: ["/remote/ws"],
    })).toThrow(/escapes its confinement root/);
  });

  // A host path on a Windows host is a drive-letter path. These cases use
  // Windows-style strings and inject the Windows host platform, so they run the
  // same on every platform.
  describe("with Windows host paths", () => {
    const winRoots = {
      sourceRoots: ["C:\\host\\src"],
      targetRoots: ["/remote/ws"],
      hostPlatform: "win32" as const,
    };
    const winOp = (sourcePath: string): SandboxSyncOperation[] => op("/remote/ws/sub", sourcePath);

    it("accepts a drive-letter source inside the root, with either separator and any case", () => {
      expect(() => assertSyncOperationsConfined(winOp("C:\\host\\src\\sub\\a.tar"), winRoots)).not.toThrow();
      expect(() => assertSyncOperationsConfined(winOp("C:/host/src/sub/a.tar"), winRoots)).not.toThrow();
      expect(() => assertSyncOperationsConfined(winOp("c:\\HOST\\Src\\a.tar"), winRoots)).not.toThrow();
      expect(() => assertSyncOperationsConfined(winOp("C:\\host\\src"), winRoots)).not.toThrow();
    });

    it("rejects a relative source", () => {
      expect(() => assertSyncOperationsConfined(winOp("host\\src\\a.tar"), winRoots))
        .toThrow(/not a confined absolute path/);
      expect(() => assertSyncOperationsConfined(winOp("C:host\\src\\a.tar"), winRoots))
        .toThrow(/not a confined absolute path/);
    });

    it("rejects a parent-traversal escape", () => {
      expect(() => assertSyncOperationsConfined(winOp("C:\\host\\src\\..\\secrets\\a.tar"), winRoots))
        .toThrow(/not a confined absolute path/);
      expect(() => assertSyncOperationsConfined(winOp("C:\\host\\src\\..\\..\\..\\Windows"), winRoots))
        .toThrow(/not a confined absolute path/);
    });

    it("rejects a path outside the root, on another drive, or a sibling with the root as a prefix", () => {
      expect(() => assertSyncOperationsConfined(winOp("C:\\other\\a.tar"), winRoots))
        .toThrow(/escapes its confinement root/);
      expect(() => assertSyncOperationsConfined(winOp("D:\\host\\src\\a.tar"), winRoots))
        .toThrow(/escapes its confinement root/);
      expect(() => assertSyncOperationsConfined(winOp("C:\\host\\src-evil\\a.tar"), winRoots))
        .toThrow(/escapes its confinement root/);
    });

    it("never matches a POSIX path against a Windows root, or the reverse", () => {
      expect(() => assertSyncOperationsConfined(winOp("/host/src/a.tar"), winRoots))
        .toThrow(/escapes its confinement root/);
      expect(() => assertSyncOperationsConfined(winOp("C:\\host\\src\\a.tar"), {
        sourceRoots: ["/host/src"], targetRoots: ["/remote/ws"], hostPlatform: "win32",
      })).toThrow(/escapes its confinement root/);
    });

    it("rejects a UNC path against the POSIX root /", () => {
      expect(() => assertSyncOperationsConfined(winOp("\\\\srv\\share\\x"), {
        sourceRoots: ["/"], targetRoots: ["/remote/ws"], hostPlatform: "win32",
      })).toThrow(/escapes its confinement root/);
    });

    it("confines UNC paths to their share root", () => {
      const uncRoots = {
        sourceRoots: ["\\\\srv\\share"],
        targetRoots: ["/remote/ws"],
        hostPlatform: "win32" as const,
      };
      expect(() => assertSyncOperationsConfined(winOp("\\\\srv\\share\\a"), uncRoots)).not.toThrow();
      expect(() => assertSyncOperationsConfined(winOp("\\\\SRV\\Share\\a"), uncRoots)).not.toThrow();
      // A UNC share root swallows extra "..", so the traversal must be caught before normalizing.
      expect(() => assertSyncOperationsConfined(winOp("\\\\srv\\share\\sub\\..\\..\\x"), uncRoots))
        .toThrow(/not a confined absolute path/);
      expect(() => assertSyncOperationsConfined(winOp("\\\\srv\\share2"), uncRoots))
        .toThrow(/escapes its confinement root/);
      expect(() => assertSyncOperationsConfined(winOp("\\\\srv\\share2\\a"), uncRoots))
        .toThrow(/escapes its confinement root/);
    });

    it("rejects device paths outright, even under a device-path root", () => {
      const devicePaths = ["\\\\?\\C:\\host\\src\\a.tar", "\\\\.\\C:\\host\\src\\a.tar"];
      for (const devicePath of devicePaths) {
        expect(() => assertSyncOperationsConfined(winOp(devicePath), winRoots))
          .toThrow(/not a confined absolute path/);
        expect(() => assertSyncOperationsConfined(winOp(devicePath), {
          ...winRoots, sourceRoots: [devicePath],
        })).toThrow(/not a confined absolute path/);
      }
    });

    it("folds ASCII letters only: the Kelvin sign is not a k", () => {
      const workRoots = {
        sourceRoots: ["C:\\work"],
        targetRoots: ["/remote/ws"],
        hostPlatform: "win32" as const,
      };
      expect(() => assertSyncOperationsConfined(winOp("C:\\WORK\\a"), workRoots)).not.toThrow();
      expect(() => assertSyncOperationsConfined(winOp("C:\\wor\u212A\\a"), workRoots))
        .toThrow(/escapes its confinement root/);
    });
  });

  // On a POSIX host a drive-letter or UNC string is just a relative file name, and
  // a backslash is a legal file-name character.
  describe("with a POSIX host", () => {
    const posixHost = "linux" as const;
    const hostOp = (sourcePath: string): SandboxSyncOperation[] => op("/remote/ws/sub", sourcePath);

    it("refuses a drive-letter or UNC path as not absolute", () => {
      for (const hostPath of ["C:\\host\\src\\a.tar", "C:/host/src/a.tar", "\\\\srv\\share\\a"]) {
        expect(() => assertSyncOperationsConfined(hostOp(hostPath), {
          sourceRoots: [hostPath], targetRoots: ["/remote/ws"], hostPlatform: posixHost,
        })).toThrow(/not a confined absolute path/);
      }
    });

    it("splits POSIX paths on / only", () => {
      expect(() => assertSyncOperationsConfined(op("/remote/ws/a\\..\\b"), {
        sourceRoots: ["/host/src"], targetRoots: ["/remote/ws"], hostPlatform: posixHost,
      })).not.toThrow();
      expect(() => assertSyncOperationsConfined(op("/remote/ws/../etc"), {
        sourceRoots: ["/host/src"], targetRoots: ["/remote/ws"], hostPlatform: posixHost,
      })).toThrow(/escapes its confinement root/);
    });
  });
});
