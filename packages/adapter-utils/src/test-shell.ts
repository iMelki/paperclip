import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface TestShellResolutionOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (candidate: string) => boolean;
}

function readWindowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const match = Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return match?.[1];
}

function windowsPathEntries(env: NodeJS.ProcessEnv): string[] {
  const value = readWindowsEnv(env, "PATH");
  if (!value) return [];
  return value
    .split(";")
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

function addUniqueWindowsPath(paths: string[], candidate: string | undefined): void {
  if (!candidate) return;
  const normalized = path.win32.normalize(candidate);
  if (!paths.some((entry) => entry.toLowerCase() === normalized.toLowerCase())) {
    paths.push(normalized);
  }
}

function collectGitRootsFromPath(
  entries: string[],
  existsSync: (candidate: string) => boolean,
): string[] {
  const roots: string[] = [];
  for (const entry of entries) {
    if (!existsSync(path.win32.join(entry, "git.exe"))) continue;
    let ancestor = path.win32.normalize(entry);
    for (let depth = 0; depth < 4; depth += 1) {
      addUniqueWindowsPath(roots, ancestor);
      const parent = path.win32.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  return roots;
}

function addKnownGitRoots(roots: string[], env: NodeJS.ProcessEnv): void {
  const programFiles = readWindowsEnv(env, "ProgramFiles") ?? "C:\\Program Files";
  const programFilesX86 = readWindowsEnv(env, "ProgramFiles(x86)");
  const localAppData = readWindowsEnv(env, "LOCALAPPDATA");
  const userProfile = readWindowsEnv(env, "USERPROFILE");

  addUniqueWindowsPath(roots, path.win32.join(programFiles, "Git"));
  addUniqueWindowsPath(roots, programFilesX86 && path.win32.join(programFilesX86, "Git"));
  addUniqueWindowsPath(roots, localAppData && path.win32.join(localAppData, "Programs", "Git"));
  addUniqueWindowsPath(
    roots,
    userProfile && path.win32.join(userProfile, "scoop", "apps", "git", "current"),
  );
}

export function resolveTestShellCommand(
  command: string,
  options: TestShellResolutionOptions = {},
): string {
  if (command !== "sh" && command !== "bash") {
    return command;
  }

  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return command === "bash" ? "/bin/bash" : "/bin/sh";
  }

  const env = options.env ?? process.env;
  const existsSync = options.existsSync ?? fs.existsSync;
  const pathEntries = windowsPathEntries(env);
  const roots = collectGitRootsFromPath(pathEntries, existsSync);
  addKnownGitRoots(roots, env);

  for (const root of roots) {
    // Git's launcher under bin/ seeds /usr/bin and /mingw64/bin for non-login
    // shells. Invoking usr/bin/sh.exe directly inherits the Windows PATH as-is,
    // which leaves core tools such as mkdir, rm, and base64 undiscoverable.
    const candidate = path.win32.join(root, "bin", `${command}.exe`);
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  for (const entry of pathEntries) {
    const candidate = path.win32.join(entry, `${command}.exe`);
    if (existsSync(candidate)) return candidate;
  }

  throw new Error(
    `Unable to locate a usable Git for Windows ${command}.exe launcher. ` +
      "Install Git for Windows or add its cmd directory to PATH.",
  );
}

export function resolveTestScriptSpawn(command: string): { command: string; args: string[] } {
  if (process.platform === "win32" && /\.(?:c|m)?js$/i.test(command)) {
    return { command: process.execPath, args: [command] };
  }
  return { command, args: [] };
}

// A real sandbox is POSIX, so its staging scripts quote POSIX paths only. A local stand-in
// runner runs them on the host, where a Windows temp path ('C:\\...') breaks them: tar reads
// "C:" as a remote host, and the Git shell's sha256sum prefixes its output with a backslash
// when the file name contains one, which reads as an upload "sha mismatch". On Windows,
// rewrite each single-quoted drive-letter path to the Git shell form ('/c/...'). Other
// platforms get the arguments unchanged.
export function toShellArgs(args: string[]): string[] {
  if (process.platform !== "win32") return [...args];
  return args.map((arg) =>
    arg.replace(
      /'([A-Za-z]):\\([^']*)'/g,
      (_match, drive: string, rest: string) => `'/${drive.toLowerCase()}/${rest.replace(/\\/g, "/")}'`,
    ),
  );
}

// GNU tar (first on PATH in a Git for Windows shell, for example in a Git hook) reads "C:" in
// a Windows path as a remote host and treats a tab-escape in a path as an escape. The host-side archive
// steps pass native Windows paths, so on Windows put a copy of the system bsdtar first on PATH.
// Call it from beforeAll and call the returned function from afterAll. Other platforms: no-op.
export async function installNativeWindowsTarFirstOnPath(): Promise<() => Promise<void>> {
  if (process.platform !== "win32") return async () => {};
  const shimDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "paperclip-test-tar-"));
  await fs.promises.copyFile(
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"),
    path.join(shimDir, "tar.exe"),
  );
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir};${savedPath ?? ""}`;
  return async () => {
    if (savedPath !== undefined) process.env.PATH = savedPath;
    await fs.promises.rm(shimDir, { recursive: true, force: true }).catch(() => undefined);
  };
}
