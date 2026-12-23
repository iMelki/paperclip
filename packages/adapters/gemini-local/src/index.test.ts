import { describe, expect, it } from "vitest";
import { DEFAULT_GEMINI_LOCAL_MODEL, models } from "./index.js";

describe("gemini_local model list", () => {
  const ids = models.map((model) => model.id);

  it("keeps the default first and lists the current model ids once each", () => {
    expect(ids[0]).toBe(DEFAULT_GEMINI_LOCAL_MODEL);
    expect(ids).toEqual(
      expect.arrayContaining([
        "gemini-4-carbon",
        "gemini-4-neon",
        "gemini-helium",
        "gemini-3.8-flash",
        "gemini-3.6-flash",
        "gemini-3.5-flash-lite",
        "gemini-3-flash-preview",
      ]),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });
});
