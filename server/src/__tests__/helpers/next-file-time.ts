import { randomUUID } from "node:crypto";
import { rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Waits until a changed file gets a later time than before this call. Older Linux
 * kernels move file times only every few milliseconds, so a change of the same size
 * right after the last one can leave a file looking unchanged.
 */
export async function nextFileTime(directory = tmpdir()): Promise<void> {
  const probe = path.join(directory, `next-file-time-${randomUUID()}`);
  const changed = async () => {
    await writeFile(probe, "x");
    return (await stat(probe, { bigint: true })).ctimeNs;
  };
  try {
    const before = await changed();
    while (await changed() === before);
  } finally {
    await rm(probe, { force: true });
  }
}
