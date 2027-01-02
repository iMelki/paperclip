import { expect, it } from "vitest";

// The serialized lane (scripts/run-vitest-stable.mjs) runs this file first. It
// translates and loads the whole server once, with time to spare, so the suites
// after it find the translated modules and keep to their own limits.
it("loads the whole server", async () => {
  const { createApp } = await import("../app.js");
  expect(createApp).toBeTypeOf("function");
}, 300_000);
