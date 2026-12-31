import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { captureAgentFiles } from "./agent-file-checkpoint.mjs";

it("notices a same-size write right after a capture, although file times move in steps", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-checkpoint-step-")));
  const live = path.join(root, "live");
  await fs.mkdir(live);
  // As on older Linux kernels, whose file clock moves only every few milliseconds.
  const coarse = <T extends { mtimeNs: bigint; ctimeNs: bigint }>(stats: T) => {
    const step = 10_000_000n;
    return Object.assign(stats, { mtimeNs: stats.mtimeNs / step * step, ctimeNs: stats.ctimeNs / step * step });
  };
  const lstat = fs.lstat.bind(fs), open = fs.open.bind(fs);
  vi.spyOn(fs, "lstat").mockImplementation((async (file: string, options: { bigint: true }) => {
    const stats = await lstat(file, options);
    return options?.bigint ? coarse(stats) : stats;
  }) as typeof fs.lstat);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    const stat = handle.stat.bind(handle);
    handle.stat = (async (options: { bigint: true }) => coarse(await stat(options))) as typeof handle.stat;
    return handle;
  });
  const file = path.join(live, "note");
  await fs.writeFile(file, "000");
  let previous = (await captureAgentFiles(live)).manifest;
  try {
    for (let round = 1; round <= 20; round += 1) {
      const text = String(round).padStart(3, "0"), output = path.join(root, `round-${round}`);
      await fs.writeFile(file, text);
      const next = await captureAgentFiles(live, previous, output);
      expect(next.stats.copiedFiles, text).toBe(1);
      expect(await fs.readFile(path.join(output, "files", "note"), "utf8")).toBe(text);
      previous = next.manifest;
    }
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});
