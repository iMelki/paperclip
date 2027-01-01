import { afterEach, expect, it, vi } from "vitest";
import { withDeadline } from "./server-harness.js";

afterEach(() => { vi.unstubAllEnvs(); });

it("gives up on a silent child after the limit, and later when CI allows for a pause", async () => {
  const never = new Promise<void>(() => {});
  const message = () => "Maintenance child is silent";
  vi.stubEnv("PAPERCLIP_TEST_PAUSE_ALLOWANCE_MS", "");
  await expect(withDeadline(never, 20, message)).rejects.toThrow(message());

  vi.stubEnv("PAPERCLIP_TEST_PAUSE_ALLOWANCE_MS", "60000");
  const late = new Promise<string>((resolve) => setTimeout(resolve, 100, "answered"));
  await expect(withDeadline(late, 20, message)).resolves.toBe("answered");
});
