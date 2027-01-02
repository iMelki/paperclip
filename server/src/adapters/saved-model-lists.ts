/**
 * Model lists that the local Codex, Claude Code, and Grok clients save on this
 * host. Reading them needs no API key and makes no model call. The files are
 * client caches, so every reader treats them as optional: a file that is
 * missing, broken, or too large gives no entries and logs one warning.
 *
 * Only model ids and display names leave this module. The files also hold
 * account and prompt data that must not reach the API.
 *
 * A future operator-maintained model file would be one more source here.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  resolveManagedCodexHomeDir,
  resolveSharedCodexHomeDir,
} from "@paperclipai/adapter-codex-local/server";
import type { AdapterModel } from "./types.js";

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_MODEL_ID_LENGTH = 200;
const COMPANY_ID_RE = /^[A-Za-z0-9_-]+$/;
// The hex name is the catalog; `published-floor.json` beside it holds no models.
const CLAUDE_CATALOG_FILE_RE = /^published-[0-9a-f]{8,}\.json$/;

export interface SavedModelList {
  /** Models the client offers in its own picker. */
  listed: AdapterModel[];
  /** Ids the client knows but hides from its picker. */
  hiddenIds: string[];
}

interface DatedList extends SavedModelList {
  fetchedAt: number;
}

const warned = new Set<string>();

function warnOnce(source: string, reason: string) {
  const key = `${source}:${reason}`;
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[paperclip] ${source} ${reason}; using the built-in model list`);
}

export function resetSavedModelListWarningsForTests() {
  warned.clear();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asModelId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id && id.length <= MAX_MODEL_ID_LENGTH ? id : null;
}

async function readSavedJson(file: string, source: string): Promise<unknown | null> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      warnOnce(source, "is not a readable file of an accepted size");
      return null;
    }
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    warnOnce(source, missing ? "is missing" : "cannot be read as JSON");
    return null;
  }
}

/**
 * Combine lists so that the most recently fetched list decides whether a model
 * is listed or hidden. Returns null when no list has a usable entry.
 */
function combine(lists: Array<DatedList | null>): SavedModelList | null {
  const listed: AdapterModel[] = [];
  const hiddenIds: string[] = [];
  const seen = new Set<string>();
  const newestFirst = lists
    .filter((list): list is DatedList => list !== null)
    .sort((a, b) => b.fetchedAt - a.fetchedAt);
  for (const list of newestFirst) {
    for (const model of list.listed) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      listed.push(model);
    }
    for (const id of list.hiddenIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      hiddenIds.push(id);
    }
  }
  return seen.size > 0 ? { listed, hiddenIds } : null;
}

function toTime(value: unknown): number {
  const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : 0;
  return Number.isFinite(time) ? time : 0;
}

/** Codex `models_cache.json`: `models[].slug` and `models[].visibility`. */
function parseCodexCache(payload: unknown): DatedList | null {
  const record = asRecord(payload);
  if (!record || !Array.isArray(record.models)) return null;
  const list: DatedList = { listed: [], hiddenIds: [], fetchedAt: toTime(record.fetched_at) };
  for (const item of record.models) {
    const model = asRecord(item);
    const id = asModelId(model?.slug);
    if (!id) continue;
    if (model?.visibility === "list") list.listed.push({ id, label: id });
    else if (model?.visibility === "hide") list.hiddenIds.push(id);
  }
  return list;
}

/** Grok `models_cache.json`: `models.<key>.info.{id,name,hidden}`. */
function parseGrokCache(payload: unknown): DatedList | null {
  const record = asRecord(payload);
  const models = asRecord(record?.models);
  if (!record || !models) return null;
  const list: DatedList = { listed: [], hiddenIds: [], fetchedAt: toTime(record.fetched_at) };
  for (const [key, value] of Object.entries(models)) {
    const info = asRecord(asRecord(value)?.info);
    if (!info) continue;
    const id = asModelId(info.id) ?? asModelId(key);
    if (!id) continue;
    if (info.hidden === true) list.hiddenIds.push(id);
    else list.listed.push({ id, label: asModelId(info.name) ?? id });
  }
  return list;
}

/** Claude Code published catalog: the `cc` surface of `model_selector_config`. */
function parseClaudeCatalog(payload: unknown): DatedList | null {
  const record = asRecord(payload);
  const surface = asRecord(asRecord(asRecord(record?.document)?.surfaces)?.cc);
  if (!record || !Array.isArray(surface?.model_selector_config)) return null;
  const list: DatedList = { listed: [], hiddenIds: [], fetchedAt: toTime(record.fetchedAt) };
  for (const config of surface.model_selector_config) {
    const models = asRecord(config)?.models;
    if (!Array.isArray(models)) continue;
    for (const item of models) {
      const model = asRecord(item);
      const id = asModelId(model?.id);
      if (!id) continue;
      const name = asModelId(model?.name);
      // A dated id shares its name with the dateless one, so show the date.
      const date = /-(\d{8})$/.exec(id)?.[1];
      list.listed.push({ id, label: name ? `Claude ${name}${date ? ` (${date})` : ""}` : id });
    }
  }
  return list;
}

async function readList(
  file: string,
  source: string,
  parse: (payload: unknown) => DatedList | null,
): Promise<DatedList | null> {
  const payload = await readSavedJson(file, source);
  if (payload === null) return null;
  let list: DatedList | null = null;
  try {
    list = parse(payload);
  } catch {
    // Reported below: a file that cannot be parsed must not fail the request.
  }
  if (!list || (list.listed.length === 0 && list.hiddenIds.length === 0)) {
    warnOnce(source, "has no model entries in the expected shape");
    return null;
  }
  return list;
}

/**
 * Codex keeps one cache per Codex home. A company has its own managed home, and
 * the host has the shared home that managed homes are seeded from. Read both.
 */
export async function readSavedCodexModels(companyId?: string): Promise<SavedModelList | null> {
  const homes = [{ dir: resolveSharedCodexHomeDir(process.env), source: "Codex model cache" }];
  if (companyId && COMPANY_ID_RE.test(companyId)) {
    const dir = resolveManagedCodexHomeDir(process.env, companyId);
    // A company without its own cache is normal, so only report a broken one.
    const file = path.join(dir, "models_cache.json");
    if (await fs.stat(file).then(() => true, () => false)) {
      homes.push({ dir, source: "company Codex model cache" });
    }
  }
  return combine(
    await Promise.all(
      homes.map((home) => readList(path.join(home.dir, "models_cache.json"), home.source, parseCodexCache)),
    ),
  );
}

export async function readSavedGrokModels(): Promise<SavedModelList | null> {
  const home = process.env.GROK_HOME?.trim() || path.join(os.homedir(), ".grok");
  return combine([await readList(path.join(home, "models_cache.json"), "Grok model cache", parseGrokCache)]);
}

export async function readSavedClaudeModels(): Promise<SavedModelList | null> {
  const home = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
  const dir = path.join(home, "cache", "model-catalog");
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const catalogs = names.filter((name) => CLAUDE_CATALOG_FILE_RE.test(name));
  if (catalogs.length === 0) {
    warnOnce("Claude Code model catalog", "is missing");
    return null;
  }
  return combine(
    await Promise.all(
      catalogs.map((name) => readList(path.join(dir, name), "Claude Code model catalog", parseClaudeCatalog)),
    ),
  );
}

/**
 * Put the saved models first, keep the rest of `base`, and drop hidden ids.
 * A label that `base` already has wins, so built-in names stay stable.
 * The adapter's default model stays even when the client hides it, because
 * agents can already use it. Its label says so.
 */
export function mergeSavedModels(
  saved: SavedModelList | null,
  base: AdapterModel[],
  defaultModelId?: string,
): AdapterModel[] {
  if (!saved) return base;
  const baseLabels = new Map(base.map((model) => [model.id, model.label]));
  const hidden = new Set(saved.hiddenIds);
  if (defaultModelId && hidden.delete(defaultModelId) && baseLabels.has(defaultModelId)) {
    baseLabels.set(defaultModelId, `${baseLabels.get(defaultModelId)} (default, hidden by the client)`);
  }
  const seen = new Set<string>();
  const merged: AdapterModel[] = [];
  for (const model of [...saved.listed, ...base]) {
    if (hidden.has(model.id) || seen.has(model.id)) continue;
    seen.add(model.id);
    merged.push({ id: model.id, label: baseLabels.get(model.id) ?? model.label });
  }
  return merged;
}
