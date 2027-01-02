// The self-hosted CI machine is paused from outside, often for about 90 seconds
// at a time, while the timers of a test go on. A test that has 90 seconds then
// runs out of time without a fault of its own. CI names the extra time here.
// Without the variable, as on a developer's machine, the limits stay as they are.
export const pauseAllowanceEnvName = "PAPERCLIP_TEST_PAUSE_ALLOWANCE_MS";

/** A test's or hook's time limit, with room for one pause of the machine. */
export function testTimeLimit(limitMs, env = process.env) {
  const configured = env[pauseAllowanceEnvName]?.trim();
  if (!configured) return limitMs;
  const allowance = Number(configured);
  if (!Number.isInteger(allowance) || allowance < 0) {
    throw new Error(`${pauseAllowanceEnvName} must be a non-negative integer of milliseconds. Received "${configured}".`);
  }
  return limitMs + allowance;
}
