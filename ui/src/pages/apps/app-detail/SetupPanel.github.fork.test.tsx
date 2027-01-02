// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ToolConnection } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitHubOAuthVerificationNotice } from "./SetupPanel";

const verified = {
  healthStatus: "healthy",
  status: "active",
  enabled: true,
  config: { oauth: { expiresAt: "2999-01-01T00:00:00.000Z" } },
};

describe("GitHub sign-in notice (fork)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function heading(overrides: Record<string, unknown> = {}) {
    const connection = { ...verified, ...overrides } as unknown as ToolConnection;
    await act(async () => root.render(<GitHubOAuthVerificationNotice connection={connection} />));
    expect(container.textContent).toContain("Saved authorization is not live access proof.");
    return container.querySelector("h2")?.textContent;
  }

  it("says verified only for a healthy, active connection with a live token", async () => {
    expect(await heading()).toBe("GitHub last verified");
  });

  it.each([
    ["an unhealthy connection", { healthStatus: "error" }],
    ["an inactive connection", { status: "draft" }],
    ["a disabled connection", { enabled: false }],
    ["an expired token", { config: { oauth: { expiresAt: "2001-01-01T00:00:00.000Z" } } }],
    ["a token with no known end", { config: { oauth: {} } }],
    ["no saved sign-in", { config: {} }],
  ])("asks to verify again for %s", async (_name, overrides) => {
    expect(await heading(overrides)).toBe("GitHub needs verification or reconnecting");
  });
});
