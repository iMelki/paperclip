import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { nextFileTime } from "./next-file-time.js";

it("gives the next change of a file a later time, and leaves nothing behind", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "next-file-time-"));
  try {
    const file = path.join(root, "note");
    for (let round = 0; round < 20; round += 1) {
      await writeFile(file, "one");
      const before = (await stat(file, { bigint: true })).ctimeNs;
      await nextFileTime(root);
      await writeFile(file, "two");
      expect((await stat(file, { bigint: true })).ctimeNs).toBeGreaterThan(before);
    }
    expect(await readdir(root)).toEqual(["note"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
