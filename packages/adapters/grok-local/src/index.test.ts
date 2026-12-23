import { describe, expect, it } from "vitest";
import { DEFAULT_GROK_LOCAL_MODEL, models } from "./index.js";

describe("grok_local model list", () => {
  const ids = models.map((model) => model.id);

  it("keeps the default first and lists the current model ids once each", () => {
    expect(ids[0]).toBe(DEFAULT_GROK_LOCAL_MODEL);
    expect(ids).toEqual(expect.arrayContaining(["grok-4.7", "grok-4.6", "grok-4.5"]));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
