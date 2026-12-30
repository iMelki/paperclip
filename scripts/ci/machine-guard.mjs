// Run a heavy CI step without letting it take the self-hosted machine down.
//
//   node scripts/ci/machine-guard.mjs [--needs <GB>] <command> [args...]
//
// The step runs at a lower CPU priority, and the kernel picks it first when
// memory runs out. The guard stops it before that: when free memory or disk
// falls under the floor, it ends the step and says why, so the job fails with a
// reason and the machine stays reachable. With --needs, the step first waits for
// that much free memory, since other work on the machine comes and goes.
//
// It also says when the whole machine was paused from outside. A paused machine
// runs nothing, so its own timers stand still while the date moves on. Tests then
// time out, or GitHub loses the runner, without anything being wrong in the code.
//
// Each report also splits the machine's use between this step and everything else
// on it, so a slow step can be told from a machine that is busy with other work.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import os from "node:os";
import { pathToFileURL } from "node:url";

const GB = 1024 ** 3;
export const MEMORY_FLOOR = 1 * GB;
// A healthy step can dip under this for a moment. When it stays there, the machine
// has only the files it is reading left to drop, and everything on it stands still.
export const MEMORY_LOW = 1.5 * GB;
const LOW_SECONDS = 45;
export const DISK_FLOOR = 2 * GB;
// Less than this can be an ordinary clock correction.
const PAUSE_SECONDS = 10;
// The guard reads every 2 seconds. A longer gap counts as this much.
const GAP_SECONDS = 5;

export function readMachine({ meminfo = () => readFileSync("/proc/meminfo", "utf8"), statfs = statfsSync, paths = [process.cwd(), os.tmpdir()] } = {}) {
  const kilobytes = (name, text) => Number(text.match(new RegExp(`^${name}:\\s+(\\d+) kB`, "m"))?.[1] ?? Number.NaN) * 1024;
  let memory = { total: os.totalmem(), available: os.freemem() };
  try {
    const text = meminfo();
    memory = { total: kilobytes("MemTotal", text), available: kilobytes("MemAvailable", text) };
  } catch {
    // Not Linux: freemem is the best there is.
  }
  const disk = Math.min(...paths.map((path) => { const s = statfs(path); return s.bavail * s.bsize; }));
  return { ...memory, disk };
}

/** The reason to stop, or null while there is room. */
export function shortage(machine, floors = {}) {
  const { memory = MEMORY_FLOOR, disk = DISK_FLOOR } = floors;
  const gb = (bytes) => (bytes / GB).toFixed(1);
  if (machine.available < memory) return `only ${gb(machine.available)} GB of ${gb(machine.total)} GB memory is left`;
  if (machine.disk < disk) return `only ${gb(machine.disk)} GB of disk is left`;
  return null;
}

/**
 * The reason to stop once memory has stayed low for a while, or null. It counts
 * only the time that the guard watched: while the machine stands still, nothing
 * uses more memory and nothing gives any back, so that time says nothing.
 */
export function lowMemoryMeter({ low = MEMORY_LOW, seconds = LOW_SECONDS, gapSeconds = GAP_SECONDS, date = Date.now } = {}) {
  let last = null;
  let watched = 0;
  return (machine) => {
    const now = date();
    if (machine.available >= low) {
      last = null;
      watched = 0;
      return null;
    }
    watched += last === null ? 0 : Math.min(now - last, gapSeconds * 1000);
    last = now;
    if (watched < seconds * 1000) return null;
    return `less than ${(low / GB).toFixed(1)} GB memory has been left for ${Math.round(watched / 1000)} seconds`;
  };
}

/** Seconds that the guard's own reading came late, although the machine's timers went on. */
export function lateMeter({ intervalMs = 2_000, timer = () => performance.now() } = {}) {
  let last = timer();
  return () => {
    const now = timer();
    const seconds = Math.round((now - last - intervalMs) / 1000);
    last = now;
    return seconds;
  };
}

/** Seconds that the date moved on while the machine's own timers did not, since the last call. */
export function pauseMeter({ date = Date.now, timer = () => performance.now() } = {}) {
  let last = { date: date(), timer: timer() };
  return () => {
    const now = { date: date(), timer: timer() };
    const seconds = Math.round((now.date - last.date - (now.timer - last.timer)) / 1000);
    last = now;
    return seconds;
  };
}

/**
 * Memory and CPU use of this step and of everything else on the machine, since the last call.
 * It names programs only, never their arguments, because a public repository's log is public.
 */
export function usageMeter({ list = () => readdirSync("/proc"), stat = (pid) => readFileSync(`/proc/${pid}/stat`, "utf8"), timer = () => performance.now(), pageBytes = 4096, ticks = 100 } = {}) {
  let last = { time: timer(), cpu: new Map() };
  return (own) => {
    const mine = new Set(own);
    const now = { time: timer(), cpu: new Map() };
    const seconds = Math.max((now.time - last.time) / 1000, 0.001);
    const total = { step: { memory: 0, cpus: 0 }, other: { memory: 0, cpus: 0 } };
    const programs = new Map();
    let pids;
    try {
      pids = list().filter((name) => /^\d+$/.test(name)).map(Number);
    } catch {
      return null;
    }
    for (const pid of pids) {
      try {
        const text = stat(pid);
        const name = text.slice(text.indexOf("(") + 1, text.lastIndexOf(")"));
        const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
        const used = Number(fields[11]) + Number(fields[12]);
        const memory = Number(fields[21]) * pageBytes;
        // A new process has used all of its time since the last call.
        const cpus = Math.max(used - (last.cpu.get(pid) ?? 0), 0) / ticks / seconds;
        now.cpu.set(pid, used);
        const side = mine.has(pid) ? total.step : total.other;
        side.memory += memory;
        side.cpus += cpus;
        if (mine.has(pid)) continue;
        const program = programs.get(name) ?? { name, count: 0, memory: 0, cpus: 0 };
        program.count += 1;
        program.memory += memory;
        program.cpus += cpus;
        programs.set(name, program);
      } catch {
        // It ended while we looked.
      }
    }
    last = now;
    const by = (key) => [...programs.values()].sort((a, b) => b[key] - a[key]).slice(0, 3);
    return { ...total, programs: [...new Set([...by("memory"), ...by("cpus")])] };
  };
}

/** The process and everything it started, also what left its process group. */
export function processTree(root, { list = () => readdirSync("/proc"), stat = (pid) => readFileSync(`/proc/${pid}/stat`, "utf8") } = {}) {
  const children = new Map();
  try {
    for (const pid of list().filter((name) => /^\d+$/.test(name))) {
      try {
        const parent = Number(stat(pid).replace(/^.*\) /s, "").split(" ")[1]);
        children.set(parent, [...(children.get(parent) ?? []), Number(pid)]);
      } catch {
        // It ended while we looked.
      }
    }
  } catch {
    return [root];
  }
  const tree = [root];
  for (let index = 0; index < tree.length; index += 1) tree.push(...(children.get(tree[index]) ?? []));
  return tree;
}

function signalAll(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

export async function runGuarded(command, args, { read = readMachine, floors, needs = 0, waitMs = 20 * 60_000, intervalMs = 2_000, reportMs = 60_000, graceMs = 10_000, paused = pauseMeter(), late = lateMeter({ intervalMs }), usage = usageMeter(), lowMemory = lowMemoryMeter(), log = console.error } = {}) {
  const report = (machine) => `memory free ${(machine.available / GB).toFixed(1)} of ${(machine.total / GB).toFixed(1)} GB, disk free ${(machine.disk / GB).toFixed(1)} GB, load ${os.loadavg()[0].toFixed(1)} on ${os.cpus().length} CPUs`;
  let first = read();
  log(`[machine-guard] start: ${report(first)}`);
  if (first.available < needs * GB) {
    log(`[machine-guard] Waiting for ${needs} GB of free memory, at most ${Math.round(waitMs / 60_000)} minutes.`);
    const deadline = Date.now() + waitMs;
    while (first.available < needs * GB && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, Math.min(intervalMs * 5, waitMs)); });
      first = read();
    }
    log(`[machine-guard] ${first.available < needs * GB ? "Trying with less" : "There is room now"}: ${report(first)}`);
  }
  const early = shortage(first, floors);
  if (early) {
    log(`[machine-guard] Not started: ${early}.`);
    return 1;
  }

  // The usual default. The self-hosted runner also gives new files group write
  // access, and tests that compare file modes expect this one.
  process.umask(0o022);
  const child = spawn(command, args, { stdio: "inherit" });
  const ended = new Promise((resolve) => {
    child.once("error", (error) => { log(`[machine-guard] ${error.message}`); resolve(1); });
    child.once("exit", (code, signal) => resolve(code ?? 128 + (os.constants.signals[signal] ?? 0)));
  });
  try {
    if (child.pid) {
      os.setPriority(child.pid, 10);
      writeFileSync(`/proc/${child.pid}/oom_score_adj`, "800");
    }
  } catch {
    // Lower priority is a courtesy. The floor below is the protection.
  }

  usage([]);
  const reportUsage = () => {
    const used = usage(processTree(child.pid));
    if (!used) return;
    const show = ({ memory, cpus }) => `${(memory / GB).toFixed(1)} GB, ${cpus.toFixed(1)} CPUs`;
    log(`[machine-guard] this step: ${show(used.step)}; the rest of the machine: ${show(used.other)} (${used.programs.map((program) => `${program.count} ${program.name} ${show(program)}`).join("; ")})`);
  };
  let stopped = null;
  let reported = Date.now();
  let kill;
  let told = [];
  const stop = (signal) => {
    told = processTree(child.pid);
    signalAll(told, signal);
    kill ??= setTimeout(() => signalAll([...new Set([...told, ...processTree(child.pid)])], "SIGKILL"), graceMs);
  };
  late(); // Start counting here, not before the wait for memory.
  const timer = setInterval(() => {
    const machine = read();
    const pause = paused();
    if (pause >= PAUSE_SECONDS) log(`[machine-guard] The whole machine was paused for ${pause} seconds, from outside this step.`);
    const delay = late();
    if (delay >= PAUSE_SECONDS) log(`[machine-guard] This reading came ${delay} seconds late: the machine stood still, or it was too busy for anything else.`);
    if (Date.now() - reported >= reportMs) {
      reported = Date.now();
      log(`[machine-guard] ${report(machine)}`);
      reportUsage();
    }
    const reason = stopped ? null : shortage(machine, floors) ?? lowMemory(machine);
    if (!reason) return;
    stopped = reason;
    reportUsage();
    log(`[machine-guard] Stopping the step: ${reason}. ${report(machine)}`);
    stop("SIGTERM");
  }, intervalMs);
  const forward = (signal) => stop(signal);
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  try {
    const code = await ended;
    if (told.length > 0) {
      // The step itself can end before the databases and workers it started.
      const deadline = Date.now() + graceMs;
      const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
      while (told.some(alive) && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 100); });
      signalAll(told, "SIGKILL");
    }
    return stopped ? 1 : code;
  } finally {
    clearInterval(timer);
    clearTimeout(kill);
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = process.argv.slice(2);
  const needs = input[0] === "--needs" ? Number(input.splice(0, 2)[1]) : 0;
  const [command, ...args] = input;
  if (!command || !Number.isFinite(needs)) {
    console.error("Usage: node scripts/ci/machine-guard.mjs [--needs <GB>] <command> [args...]");
    process.exit(2);
  }
  process.exit(await runGuarded(command, args, { needs }));
}
