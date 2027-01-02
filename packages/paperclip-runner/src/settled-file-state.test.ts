import type { BigIntStats } from "node:fs";
import { expect, it, vi } from "vitest";
import { settledFileState } from "./settled-file-state.js";

const changed = (millisecondsAgo: number) => ({ ctimeNs: BigInt(Date.now() - millisecondsAgo) * 1_000_000n }) as BigIntStats;

it("waits while a later write could still get the same file time", async () => {
  const written = changed(0);
  const read = vi.fn(async () => written);
  const startedAt = Date.now();
  await expect(settledFileState(read)).resolves.toBe(written);
  expect(read.mock.calls.length).toBeGreaterThan(1);
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(19);
});

it("returns the state that the file has after the wait", async () => {
  const states = [changed(0), changed(60_000)];
  await expect(settledFileState(async () => states.shift()!)).resolves.toMatchObject({ ctimeNs: expect.any(BigInt) });
  expect(states).toEqual([]);
});

it.each([60_000, -60_000])("doesn't wait for a file that changed %i ms ago by this machine's clock", async (age) => {
  const read = vi.fn(async () => changed(age));
  await settledFileState(read);
  expect(read).toHaveBeenCalledOnce();
});

it("stops waiting for a file that never stops changing", async () => {
  const read = vi.fn(async () => changed(0));
  await settledFileState(read);
  expect(read).toHaveBeenCalledTimes(6);
});
