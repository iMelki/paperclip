import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nextFileClockTick } from "./native-distribution-integrity.test-support.js";

it("gives a file that is rewritten at once a later time", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-acpx-clock-test-"));
  try {
    const path = join(directory, "file");
    const time = async () => (await stat(path, { bigint: true })).ctimeNs;
    // Without the wait, some of these pairs carry the same time.
    for (let round = 0; round < 50; round += 1) {
      await writeFile(path, "before");
      const before = await time();
      await nextFileClockTick(path);
      await writeFile(path, "after!");
      expect(await time()).toBeGreaterThan(before);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
