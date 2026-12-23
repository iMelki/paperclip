import { describe, expect, it } from "vitest";
import { models } from "./index.js";
import { isBedrockModelId } from "./server/index.js";

describe("claude_local model list", () => {
  const ids = models.map((model) => model.id);

  it("lists the current model ids once each", () => {
    expect(ids).toEqual(
      expect.arrayContaining([
        "claude-opus-5-6",
        "claude-fable-5-2",
        "claude-sonnet-5-6",
        "claude-haiku-5-5",
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "claude-fable-5-1",
      ]),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("tells Bedrock ids apart from the listed ids", () => {
    expect(ids.filter(isBedrockModelId)).toEqual([]);
    expect(isBedrockModelId("us.anthropic.claude-opus-4-8-v1")).toBe(true);
    expect(isBedrockModelId("arn:aws:bedrock:region:account:inference-profile/example")).toBe(true);
  });
});
