import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { lateMeter, lowMemoryMeter, pauseMeter, processTree, readMachine, runGuarded, shortage, usageMeter } from "./machine-guard.mjs";

const GB = 1024 ** 3;
const room = { total: 16 * GB, available: 8 * GB, disk: 50 * GB };
const node = process.execPath;

test("reads available memory and the smallest free disk", () => {
  const machine = readMachine({
    meminfo: () => "MemTotal:       16000000 kB\nMemFree:          100000 kB\nMemAvailable:    8000000 kB\n",
    statfs: (path) => ({ bavail: path === "/small" ? 10 : 20, bsize: 4096 }),
    paths: ["/big", "/small"],
  });
  assert.deepEqual(machine, { total: 16_000_000 * 1024, available: 8_000_000 * 1024, disk: 40_960 });
});

test("names what ran short, and nothing while there is room", () => {
  assert.equal(shortage(room), null);
  assert.match(shortage({ ...room, available: 0.5 * GB }), /only 0\.5 GB of 16\.0 GB memory/);
  assert.match(shortage({ ...room, disk: 1 * GB }), /only 1\.0 GB of disk/);
});

test("gives a step that runs low a moment, and stops one that stays low", async () => {
  let time = 0;
  const low = lowMemoryMeter({ date: () => time });
  const at = (seconds, gigabytes) => { time = seconds * 1000; return low({ ...room, available: gigabytes * GB }); };
  // One reading every 2 seconds, as the guard does; the last answer counts.
  const from = (start, end, gigabytes) => { let answer = null; for (let second = start; second <= end; second += 2) answer = at(second, gigabytes); return answer; };
  assert.equal(from(0, 40, 1.2), null);
  assert.equal(at(42, 1.6), null);
  assert.equal(from(44, 88, 1.4), null);
  assert.equal(at(90, 1.4), "less than 1.5 GB memory has been left for 46 seconds");

  const lines = [];
  const code = await runGuarded(node, ["-e", "setInterval(() => {}, 1000)"], {
    read: () => ({ ...room, available: 1.2 * GB }), lowMemory: lowMemoryMeter({ seconds: 0.2 }), intervalMs: 50, graceMs: 200, log: (line) => lines.push(line),
  });
  assert.equal(code, 1);
  assert.match(lines.at(-1), /Stopping the step: less than 1\.5 GB/);
});

test("doesn't count the time that the machine stood still as low memory", () => {
  let time = 0;
  const low = lowMemoryMeter({ date: () => time });
  const at = (seconds) => { time = seconds * 1000; return low({ ...room, available: 1.4 * GB }); };
  assert.equal(at(0), null);
  assert.equal(at(94), null);
  for (let second = 96; second < 94 + 40; second += 2) assert.equal(at(second), null);
  assert.equal(at(134), "less than 1.5 GB memory has been left for 45 seconds");
});

test("finds descendants through their parents", () => {
  const stat = { 1: "1 (init) S 0", 5: "5 (a b) c) S 1", 6: "6 (sh) S 5", 7: "7 (pg) S 6", 8: "8 (x) S 1" };
  assert.deepEqual(processTree(5, { list: () => [...Object.keys(stat), "self"], stat: (pid) => stat[pid] }), [5, 6, 7]);
});

test("tells a paused machine from a slow one, and says so", async () => {
  const clock = { date: 0, timer: 0 };
  const paused = pauseMeter({ date: () => clock.date, timer: () => clock.timer });
  Object.assign(clock, { date: 90_000, timer: 90_000 });
  assert.equal(paused(), 0);
  Object.assign(clock, { date: 390_000, timer: 95_000 });
  assert.equal(paused(), 295);
  assert.equal(paused(), 0);

  const lines = [];
  const pauses = [0, 295, 3];
  await runGuarded(node, ["-e", "setTimeout(() => {}, 400)"], { read: () => room, intervalMs: 20, paused: () => pauses.shift() ?? 0, log: (line) => lines.push(line) });
  assert.deepEqual(lines.filter((line) => line.includes("paused")), ["[machine-guard] The whole machine was paused for 295 seconds, from outside this step."]);
});

test("says when its own reading came late, although the machine's timers went on", async () => {
  let time = 0;
  const late = lateMeter({ intervalMs: 2_000, timer: () => time });
  time = 2_300;
  assert.equal(late(), 0);
  time = 97_300;
  assert.equal(late(), 93);
  time = 99_300;
  assert.equal(late(), 0);

  const lines = [];
  const delays = [500, 0, 93, 4]; // The first answer covers the time before the step.
  await runGuarded(node, ["-e", "setTimeout(() => {}, 400)"], { read: () => room, intervalMs: 20, late: () => delays.shift() ?? 0, log: (line) => lines.push(line) });
  assert.deepEqual(lines.filter((line) => line.includes("late")), ["[machine-guard] This reading came 93 seconds late: the machine stood still, or it was too busy for anything else."]);
});

test("splits memory and CPU use between the step and the rest, naming programs only", () => {
  // Fields after the name: state, parent, ..., user ticks (12th), system ticks (13th), ..., resident pages (22nd).
  const line = (pid, name, used, pages) => `${pid} (${name}) S 1 ${"0 ".repeat(9)}${used} 0 ${"0 ".repeat(8)}${pages} 0`;
  let processes = { 5: line(5, "node", 100, 1000), 8: line(8, "a (b) c", 1000, 5000), 9: line(9, "a (b) c", 0, 1000) };
  let time = 0;
  const usage = usageMeter({ list: () => [...Object.keys(processes), "self", "77"], stat: (pid) => processes[pid] ?? assert.fail("gone"), timer: () => time, pageBytes: 1, ticks: 100 });
  time = 10_000;
  usage([5]);
  processes = { 5: line(5, "node", 300, 2000), 8: line(8, "a (b) c", 3000, 5000), 9: line(9, "a (b) c", 1000, 1000) };
  time = 20_000;
  assert.deepEqual(usage([5]), {
    step: { memory: 2000, cpus: 0.2 },
    other: { memory: 6000, cpus: 3 },
    programs: [{ name: "a (b) c", count: 2, memory: 6000, cpus: 3 }],
  });
  assert.equal(usageMeter({ list: () => { throw new Error("no /proc"); } })([5]), null);
});

test("reports what else runs on the machine beside its own figures", async () => {
  const lines = [];
  await runGuarded(node, ["-e", "setTimeout(() => {}, 400)"], { read: () => room, intervalMs: 20, reportMs: 100, log: (line) => lines.push(line) });
  assert.match(lines.join("\n"), /this step: \d+\.\d GB, \d+\.\d CPUs; the rest of the machine: \d+\.\d GB/);
});

test("passes the step's own result through", async () => {
  const options = { read: () => room, log: () => {} };
  assert.equal(await runGuarded(node, ["-e", ""], options), 0);
  assert.equal(await runGuarded(node, ["-e", "process.exit(7)"], options), 7);
  assert.equal(await runGuarded("/no/such/command", [], options), 1);
});

test("gives the step the usual file permissions", async (t) => {
  const before = process.umask(0o002);
  t.after(() => process.umask(before));
  assert.equal(await runGuarded(node, ["-e", "process.exit(process.umask())"], { read: () => room, log: () => {} }), 0o022);
});

test("waits for the memory a step needs, and tries anyway after the limit", async () => {
  const lines = [];
  let reads = 0;
  const options = { needs: 7, intervalMs: 10, log: (line) => lines.push(line) };
  assert.equal(await runGuarded(node, ["-e", ""], { ...options, read: () => ({ ...room, available: (reads++ < 3 ? 5 : 8) * GB }) }), 0);
  assert.match(lines.join("\n"), /Waiting for 7 GB[\s\S]*There is room now/);
  lines.length = 0;
  assert.equal(await runGuarded(node, ["-e", ""], { ...options, waitMs: 60, read: () => ({ ...room, available: 5 * GB }) }), 0);
  assert.match(lines.join("\n"), /Trying with less/);
});

test("does not start when the machine is already short", async () => {
  const lines = [];
  assert.equal(await runGuarded(node, ["-e", ""], { read: () => ({ ...room, disk: 0 }), log: (line) => lines.push(line) }), 1);
  assert.match(lines.at(-1), /Not started: only 0\.0 GB of disk/);
});

test("stops a step that runs the machine short, also one that ignores the first signal", async () => {
  const lines = [];
  let reads = 0;
  const started = Date.now();
  const code = await runGuarded(node, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {
    read: () => (reads++ < 3 ? room : { ...room, available: 0.2 * GB }),
    intervalMs: 100, graceMs: 200, log: (line) => lines.push(line),
  });
  assert.equal(code, 1);
  assert.ok(Date.now() - started < 20_000);
  assert.match(lines.at(-1), /Stopping the step: only 0\.2 GB/);
});

test("also stops what the step started when the step itself ends first", async () => {
  const script = "const c=require('node:child_process').spawn(process.execPath,['-e','process.on(\"SIGTERM\",()=>{});setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});require('node:fs').writeFileSync(process.argv[1],String(c.pid));setInterval(()=>{},1000)";
  const directory = mkdtempSync(path.join(tmpdir(), "machine-guard-"));
  const file = path.join(directory, "pid");
  try {
    const written = () => { try { return Number(readFileSync(file, "utf8")) > 0; } catch { return false; } };
    let since = 0;
    const code = await runGuarded(node, ["-e", script, file], {
      // A few more looks after the child is up, so it has set its handler.
      read: () => (written() && since++ > 5 ? { ...room, available: 0 } : room),
      intervalMs: 100, graceMs: 300, log: () => {},
    });
    assert.equal(code, 1);
    const pid = Number(readFileSync(file, "utf8"));
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    const state = () => { try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")[0]; } catch { return "gone"; } };
    assert.match(state(), /gone|Z/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
