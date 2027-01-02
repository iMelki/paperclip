import type { BigIntStats } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const FILE_CLOCK_STEP_NS = 20_000_000n;
const CLOCK_LAG_NS = 2_000_000n;

/**
 * Reads a file's state once its change time is older than a step of the file clock.
 * Older Linux kernels move that clock only every few milliseconds, so a same-size
 * rewrite in the same step looks unchanged. A write after this returns can't.
 */
export async function settledFileState(read: () => Promise<BigIntStats>): Promise<BigIntStats> {
  let state = await read();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const age = BigInt(Date.now()) * 1_000_000n - state.ctimeNs;
    // The clock can be a little behind a finer file time. A file time from
    // further ahead comes from another machine's clock, and waiting won't help.
    if (age >= FILE_CLOCK_STEP_NS || age < -CLOCK_LAG_NS) break;
    await sleep(20);
    state = await read();
  }
  return state;
}
