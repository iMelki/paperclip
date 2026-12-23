import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CODEX_LOCAL_MODEL,
  models as codexBuiltInModels,
} from "@paperclipai/adapter-codex-local";
import { listCodexModels, refreshCodexModels, resetCodexModelsCacheForTests } from "../adapters/codex-models.js";

describe("Codex models and the saved client list", () => {
  let root: string;

  async function writeCache(codexHome: string, entries: Array<[string, string]>) {
    await fs.mkdir(codexHome, { recursive: true });
    await fs.writeFile(
      path.join(codexHome, "models_cache.json"),
      JSON.stringify({
        fetched_at: "2026-12-02T00:00:00Z",
        models: entries.map(([slug, visibility]) => ({ slug, visibility })),
      }),
    );
  }

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-models-"));
    vi.stubEnv("CODEX_HOME", path.join(root, "codex"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(root, "paperclip"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    vi.stubEnv("OPENAI_API_KEY", "");
    resetCodexModelsCacheForTests();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("reads the list saved in the company's managed Codex home", async () => {
    const companyHome = path.join(root, "paperclip", "instances", "default", "companies", "company-1", "codex-home");
    await writeCache(companyHome, [["gpt-company-only", "list"]]);

    const scoped = await listCodexModels({ companyId: "company-1" });
    const unscoped = await listCodexModels();

    expect(scoped[0]?.id).toBe("gpt-company-only");
    expect(unscoped).toEqual(codexBuiltInModels);
  });

  it("reads the saved list again on refresh", async () => {
    const codexHome = path.join(root, "codex");
    await writeCache(codexHome, [["gpt-first", "list"]]);
    expect((await listCodexModels())[0]?.id).toBe("gpt-first");

    await writeCache(codexHome, [["gpt-second", "list"]]);

    expect((await refreshCodexModels())[0]?.id).toBe("gpt-second");
  });

  it("keeps the default model, marked, when the client hides it", async () => {
    await writeCache(path.join(root, "codex"), [[DEFAULT_CODEX_LOCAL_MODEL, "hide"]]);

    for (const models of [await listCodexModels(), await refreshCodexModels()]) {
      const kept = models.find((model) => model.id === DEFAULT_CODEX_LOCAL_MODEL);
      expect(kept?.label).toContain("(default, hidden by the client)");
    }
  });
});
