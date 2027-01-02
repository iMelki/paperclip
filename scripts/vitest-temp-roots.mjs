// Temporary folders of the stable Vitest runner. Each holds a Paperclip home and
// an embedded Postgres template, over 100 MB, so a machine that keeps its /tmp
// between runs fills up unless they go away again.
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

const PATTERN = /^pcvt-(\d+)-\d+-/;
const HOUR = 60 * 60 * 1000;

function remove(directory) {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // A child may still hold a file. The next run's sweep takes it.
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

const open = new Set();

export function createTestRoot(parent, invocation) {
  const root = mkdtempSync(path.join(parent, `pcvt-${process.pid}-${invocation}-`));
  if (open.size === 0) process.once("exit", removeTestRoots);
  open.add(root);
  return root;
}

export function removeTestRoot(root) {
  open.delete(root);
  remove(root);
}

/** Also covers the runner's early exits after a failure. */
function removeTestRoots() {
  for (const root of open) remove(root);
  open.clear();
}

/** Folders of runs that were killed: ours, over an hour old, and their process is gone. */
export function sweepTestRoots(parent, { now = Date.now(), alive = isRunning, uid = process.getuid?.() } = {}) {
  const removed = [];
  for (const name of readdirSync(parent)) {
    const pid = Number(name.match(PATTERN)?.[1]);
    if (!pid || alive(pid)) continue;
    const directory = path.join(parent, name);
    try {
      const info = lstatSync(directory);
      if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || now - info.mtimeMs < HOUR) continue;
    } catch {
      continue;
    }
    remove(directory);
    removed.push(name);
  }
  return removed;
}
