import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { models as claudeBuiltInModels } from "@paperclipai/adapter-claude-local";
import { resetClaudeModelsCacheForTests } from "@paperclipai/adapter-claude-local/server";
import {
  DEFAULT_CODEX_LOCAL_MODEL,
  models as codexBuiltInModels,
} from "@paperclipai/adapter-codex-local";
import { DEFAULT_GROK_LOCAL_MODEL, models as grokBuiltInModels } from "@paperclipai/adapter-grok-local";
import { listAdapterModels, refreshAdapterModels } from "../adapters/index.js";
import { resetCodexModelsCacheForTests } from "../adapters/codex-models.js";
import { resetSavedModelListWarningsForTests } from "../adapters/saved-model-lists.js";

vi.mock("acpx/runtime", () => ({
  createAcpRuntime: vi.fn(),
  createAgentRegistry: vi.fn(),
  createRuntimeStore: vi.fn(),
  isAcpRuntimeError: vi.fn(() => false),
}));

const ENV_KEYS = [
  "CODEX_HOME",
  "GROK_HOME",
  "CLAUDE_CONFIG_DIR",
  "PAPERCLIP_HOME",
  "PAPERCLIP_INSTANCE_ID",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "PAPERCLIP_ADAPTER_MODELS",
] as const;

async function writeFile(file: string, content: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
}

function codexCache(fetchedAt: string, entries: Array<[string, string]>) {
  return {
    fetched_at: fetchedAt,
    identity: "account-identity-marker",
    models: entries.map(([slug, visibility]) => ({ slug, visibility, base_instructions: "prompt-marker" })),
  };
}

describe("saved client model lists", () => {
  const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
  let root: string;

  const codexFile = () => path.join(root, "codex", "models_cache.json");
  const companyCodexFile = (companyId: string) =>
    path.join(root, "paperclip", "instances", "default", "companies", companyId, "codex-home", "models_cache.json");
  const ids = (models: Array<{ id: string }>) => models.map((model) => model.id);

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      originalEnv[key] = process.env[key];
      delete process.env[key];
    }
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-saved-models-"));
    process.env.CODEX_HOME = path.join(root, "codex");
    process.env.GROK_HOME = path.join(root, "grok");
    process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip");
    resetCodexModelsCacheForTests();
    resetClaudeModelsCacheForTests();
    resetSavedModelListWarningsForTests();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  it("offers the models that the Codex client lists, ahead of the built-in ones", async () => {
    await writeFile(codexFile(), codexCache("2026-12-02T00:00:00Z", [["gpt-new-a", "list"], ["gpt-new-b", "list"]]));

    const models = await listAdapterModels("codex_local");

    expect(ids(models).slice(0, 2)).toEqual(["gpt-new-a", "gpt-new-b"]);
    expect(ids(models)).toEqual(expect.arrayContaining(ids(codexBuiltInModels)));
  });

  it("leaves out hidden Codex models, including built-in ones", async () => {
    const hiddenBuiltIn = codexBuiltInModels[0]!.id;
    await writeFile(
      codexFile(),
      codexCache("2026-12-02T00:00:00Z", [["gpt-new-a", "list"], ["gpt-secret", "hide"], [hiddenBuiltIn, "hide"]]),
    );

    const models = ids(await listAdapterModels("codex_local"));

    expect(models).toContain("gpt-new-a");
    expect(models).not.toContain("gpt-secret");
    expect(models).not.toContain(hiddenBuiltIn);
  });

  it("keeps the Codex default model when the client hides it, and says so", async () => {
    await writeFile(
      codexFile(),
      codexCache("2026-12-02T00:00:00Z", [["gpt-new-a", "list"], [DEFAULT_CODEX_LOCAL_MODEL, "hide"]]),
    );

    const models = await listAdapterModels("codex_local");

    expect(models.filter((model) => model.id === DEFAULT_CODEX_LOCAL_MODEL)).toEqual([
      { id: DEFAULT_CODEX_LOCAL_MODEL, label: `${DEFAULT_CODEX_LOCAL_MODEL} (default, hidden by the client)` },
    ]);
    expect(models[0]?.id).toBe("gpt-new-a");
  });

  it("keeps the Grok default model when the client hides it", async () => {
    await writeFile(path.join(root, "grok", "models_cache.json"), {
      fetched_at: "2026-12-02T00:00:00Z",
      models: { [DEFAULT_GROK_LOCAL_MODEL]: { info: { id: DEFAULT_GROK_LOCAL_MODEL, hidden: true } } },
    });

    expect(ids(await listAdapterModels("grok_local"))).toContain(DEFAULT_GROK_LOCAL_MODEL);
  });

  it("returns only model ids and labels", async () => {
    await writeFile(codexFile(), codexCache("2026-12-02T00:00:00Z", [["gpt-new-a", "list"]]));

    const payload = JSON.stringify(await listAdapterModels("codex_local"));

    expect(payload).not.toContain("account-identity-marker");
    expect(payload).not.toContain("prompt-marker");
    expect(payload).not.toContain(path.basename(root));
  });

  it.each([
    ["broken", "{not json"],
    ["in an unexpected shape", JSON.stringify({ models: "nope" })],
    ["oversized", " ".repeat(8 * 1024 * 1024 + 1)],
  ])("uses the built-in Codex list and warns once when the file is %s", async (_label, content) => {
    await writeFile(codexFile(), content);

    await listAdapterModels("codex_local");
    const models = await refreshAdapterModels("codex_local");

    expect(models).toEqual(codexBuiltInModels);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("uses the built-in Codex list and warns once when the file is missing", async () => {
    await listAdapterModels("codex_local");
    const models = await refreshAdapterModels("codex_local");

    expect(models).toEqual(codexBuiltInModels);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Codex model cache is missing"));
  });

  it("adds a company's own Codex list only for that company", async () => {
    await writeFile(codexFile(), codexCache("2026-12-01T00:00:00Z", [["gpt-host", "list"]]));
    await writeFile(companyCodexFile("company-a"), codexCache("2026-12-02T00:00:00Z", [["gpt-company", "list"]]));

    const own = ids(await listAdapterModels("codex_local", { companyId: "company-a" }));
    const other = ids(await listAdapterModels("codex_local", { companyId: "company-b" }));

    expect(own.slice(0, 2)).toEqual(["gpt-company", "gpt-host"]);
    expect(other).toContain("gpt-host");
    expect(other).not.toContain("gpt-company");
  });

  it("lets the most recently fetched Codex list decide visibility", async () => {
    await writeFile(codexFile(), codexCache("2026-12-02T00:00:00Z", [["gpt-retired", "hide"]]));
    await writeFile(companyCodexFile("company-a"), codexCache("2026-11-01T00:00:00Z", [["gpt-retired", "list"]]));

    const models = ids(await listAdapterModels("codex_local", { companyId: "company-a" }));

    expect(models).not.toContain("gpt-retired");
  });

  it("ignores a company id that is not a plain directory name", async () => {
    await writeFile(path.join(root, "paperclip", "instances", "default", "codex-home", "models_cache.json"),
      codexCache("2026-12-02T00:00:00Z", [["gpt-outside", "list"]]));

    const models = ids(await listAdapterModels("codex_local", { companyId: ".." }));

    expect(models).not.toContain("gpt-outside");
  });

  it("offers the visible models that the Grok client saved", async () => {
    await writeFile(path.join(root, "grok", "models_cache.json"), {
      fetched_at: "2026-12-02T00:00:00Z",
      models: {
        "grok-new": { info: { id: "grok-new", name: "Grok New", hidden: false } },
        "grok-secret": { info: { id: "grok-secret", hidden: true } },
      },
    });

    const models = await listAdapterModels("grok_local");

    expect(models[0]).toEqual({ id: "grok-new", label: "Grok New" });
    expect(ids(models)).not.toContain("grok-secret");
    expect(ids(models)).toEqual(expect.arrayContaining(ids(grokBuiltInModels)));
  });

  it("offers the models in the Claude Code published catalog", async () => {
    await writeFile(path.join(root, "claude", "cache", "model-catalog", "published-abc123def456.json"), {
      fetchedAt: 1,
      document: {
        surfaces: {
          cc: { model_selector_config: [{ models: [{ id: "claude-new-9", name: "New 9" }] }] },
        },
      },
    });

    const models = await listAdapterModels("claude_local");

    expect(models[0]).toEqual({ id: "claude-new-9", label: "Claude New 9" });
    expect(ids(models)).toEqual(expect.arrayContaining(ids(claudeBuiltInModels)));
  });

  it("skips the Claude floor file beside the catalog without a warning", async () => {
    const dir = path.join(root, "claude", "cache", "model-catalog");
    await writeFile(path.join(dir, "published-floor.json"), { version: 1, sources: {} });
    await writeFile(path.join(dir, "published-dd94e277e34558eb.json"), {
      fetchedAt: 1,
      document: { surfaces: { cc: { model_selector_config: [{ models: [{ id: "claude-new-9" }] }] } } },
    });

    expect(ids(await listAdapterModels("claude_local"))).toContain("claude-new-9");
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("picks up a changed Grok list on refresh", async () => {
    const file = path.join(root, "grok", "models_cache.json");
    const cache = (id: string) => ({ fetched_at: "2026-12-02T00:00:00Z", models: { [id]: { info: { id } } } });
    await writeFile(file, cache("grok-before"));
    expect(ids(await listAdapterModels("grok_local"))).toContain("grok-before");

    await writeFile(file, cache("grok-after"));
    const refreshed = ids(await refreshAdapterModels("grok_local"));

    expect(refreshed).toContain("grok-after");
    expect(refreshed).not.toContain("grok-before");
  });

  it("keeps a declared model list on refresh", async () => {
    process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({ grok_local: [{ id: "grok-only-this" }] });

    await expect(refreshAdapterModels("grok_local")).resolves.toEqual([
      { id: "grok-only-this", label: "grok-only-this" },
    ]);
  });

  it("does not add the Claude catalog to Bedrock ids", async () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = "1";
    await writeFile(path.join(root, "claude", "cache", "model-catalog", "published-abc123def456.json"), {
      fetchedAt: 1,
      document: { surfaces: { cc: { model_selector_config: [{ models: [{ id: "claude-new-9" }] }] } } },
    });

    const models = ids(await listAdapterModels("claude_local"));

    expect(models).not.toContain("claude-new-9");
  });

  const clientFiles = [
    ["codex_local", "gpt-new-a", () => codexFile(), (fetchedAt: unknown) =>
      ({ fetched_at: fetchedAt, models: [{ slug: "gpt-new-a", visibility: "list" }] })],
    ["grok_local", "grok-new", () => path.join(root, "grok", "models_cache.json"), (fetchedAt: unknown) =>
      ({ fetched_at: fetchedAt, models: { "grok-new": { info: { id: "grok-new" } } } })],
    ["claude_local", "claude-new-9",
      () => path.join(root, "claude", "cache", "model-catalog", "published-abc123def456.json"),
      (fetchedAt: unknown) => ({
        fetchedAt,
        document: { surfaces: { cc: { model_selector_config: [{ models: [{ id: "claude-new-9" }] }] } } },
      })],
  ] as const;

  it.each(clientFiles)("reads %s models past a timestamp that cannot become text", async (type, id, file, content) => {
    await writeFile(file(), content({ toString: null, valueOf: null }));

    await expect(listAdapterModels(type).then(ids)).resolves.toContain(id);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each(clientFiles)("gives the built-in %s list and one warning when parsing fails", async (type, id, file, content) => {
    const parse = Date.parse;
    vi.spyOn(Date, "parse").mockImplementation((value) => {
      if (value === "unexpected") throw new Error("unexpected parse failure");
      return parse(value);
    });
    await writeFile(file(), content("unexpected"));

    const first = await listAdapterModels(type).then(ids);
    await listAdapterModels(type);

    expect(first).not.toContain(id);
    expect(first.length).toBeGreaterThan(0);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("skips Grok entries without an info object and keeps the key of an entry without an id", async () => {
    await writeFile(path.join(root, "grok", "models_cache.json"), {
      models: {
        "grok-empty": {},
        "grok-null": null,
        "grok-text": "broken",
        "grok-list-info": { info: [] },
        "grok-keyed": { info: { name: "Keyed" } },
      },
    });

    const models = await listAdapterModels("grok_local");

    expect(models[0]).toEqual({ id: "grok-keyed", label: "Keyed" });
    expect(ids(models)).toEqual(["grok-keyed", ...ids(grokBuiltInModels)]);
  });
});
