/**
 * What a settings provider's API lists (`"fetchModels": true`): GET
 * `<baseURL>/models`, keep the chat models that can call tools, one entry per
 * model with the other ids it answers to, and keep the last list in
 * `~/.agent-sh/cache/models/<provider>.json` for the next start and for when
 * the API cannot be reached.
 *
 * The catalog offers nothing by itself: a model is in the model picker only
 * when the provider's `models` list in settings.json names it. The catalog
 * says what there is to name and what each model can do.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR } from "../../core/settings.js";
import { normalizeReasoningLevels } from "../../core/reasoning-levels.js";

export interface CatalogModel {
  id: string;
  /** The other ids the API serves this model under (Mistral:
   *  `mistral-large-latest` for `mistral-large-4`). */
  aliases: string[];
  reasoning?: boolean;
  contextWindow?: number;
  modalities?: ("text" | "image")[];
  reasoningLevels?: string[];
}

/** One entry of an OpenAI-style `/models` answer, with the fields servers
 *  add: Mistral (capabilities, aliases, reasoning_efforts), llama.cpp
 *  (meta.n_ctx), vLLM (max_model_len). */
interface RawModel {
  id?: unknown;
  name?: unknown;
  aliases?: unknown;
  capabilities?: unknown;
  deprecation?: unknown;
  reasoning_efforts?: unknown;
  max_context_length?: unknown;
  context_length?: unknown;
  context_window?: unknown;
  max_model_len?: unknown;
  meta?: { n_ctx?: unknown } | null;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.length > 0) : [];

const positive = (...values: unknown[]): number | undefined =>
  values.find((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);

/** The flags a server reports, when it reports them as an object of booleans. */
function capabilities(raw: RawModel): Record<string, unknown> | undefined {
  const c = raw.capabilities;
  return c && typeof c === "object" && !Array.isArray(c) ? c as Record<string, unknown> : undefined;
}

/** ash needs a chat model that can call tools. A server that does not say
 *  what a model can do keeps all of them; one that sets a deprecation date
 *  has the model on its way out. */
function usable(raw: RawModel): boolean {
  if (raw.deprecation !== undefined && raw.deprecation !== null) return false;
  const c = capabilities(raw);
  if (!c) return true;
  if ("completion_chat" in c && c.completion_chat !== true) return false;
  if ("function_calling" in c && c.function_calling !== true) return false;
  return true;
}

function toModel(id: string, raw: RawModel): CatalogModel {
  const c = capabilities(raw);
  const model: CatalogModel = { id, aliases: [] };
  if (typeof c?.reasoning === "boolean") model.reasoning = c.reasoning;
  // Mistral says "none" for no reasoning; ash calls that level "off".
  const levels = normalizeReasoningLevels(strings(raw.reasoning_efforts).map((l) => l === "none" ? "off" : l));
  if (levels) {
    model.reasoningLevels = levels;
    model.reasoning ??= true;
  }
  const contextWindow = positive(raw.max_context_length, raw.context_length, raw.context_window, raw.max_model_len, raw.meta?.n_ctx);
  if (contextWindow) model.contextWindow = contextWindow;
  if (typeof c?.vision === "boolean") model.modalities = c.vision ? ["text", "image"] : ["text"];
  return model;
}

/** The models of a `/models` answer that ash can use, one per model: an
 *  entry whose id is an alias of one already listed joins it. A model is
 *  listed under the id the API names it by (Mistral's `name`), else under
 *  the id of its first entry. */
export function parseCatalog(body: unknown): CatalogModel[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: CatalogModel[] = [];
  const byId = new Map<string, CatalogModel>();
  for (const raw of data as RawModel[]) {
    if (!raw || typeof raw.id !== "string" || !raw.id || !usable(raw)) continue;
    const ids = [raw.id, ...strings(raw.aliases)];
    let model = ids.map((id) => byId.get(id)).find((m) => m !== undefined);
    if (!model) {
      const main = typeof raw.name === "string" && ids.includes(raw.name) ? raw.name : raw.id;
      model = toModel(main, raw);
      out.push(model);
      byId.set(main, model);
    }
    for (const id of ids) {
      if (id === model.id || byId.has(id)) continue;
      model.aliases.push(id);
      byId.set(id, model);
    }
  }
  return out;
}

/** The catalog model `id` names, by its id or one of its aliases. */
export function findCatalogModel(models: CatalogModel[], id: string): CatalogModel | undefined {
  return models.find((m) => m.id === id) ?? models.find((m) => m.aliases.includes(id));
}

export function catalogCachePath(provider: string): string {
  return path.join(CONFIG_DIR, "cache", "models", `${encodeURIComponent(provider)}.json`);
}

interface CacheFile {
  baseURL?: unknown;
  fetchedAt?: unknown;
  models?: unknown;
}

/** The list cached for `provider`, when it was fetched from `baseURL`. */
export function readCatalogCache(provider: string, baseURL: string): CatalogModel[] | null {
  let file: CacheFile;
  try {
    file = JSON.parse(fs.readFileSync(catalogCachePath(provider), "utf-8")) as CacheFile;
  } catch {
    return null;
  }
  if (file?.baseURL !== baseURL || !Array.isArray(file.models)) return null;
  return (file.models as Array<Partial<CatalogModel>>)
    .filter((m): m is CatalogModel => typeof m?.id === "string" && Array.isArray(m.aliases));
}

/** Keeps the list for the next start; a cache that cannot be written only
 *  costs that start its list until the fetch answers. */
export function writeCatalogCache(provider: string, baseURL: string, models: CatalogModel[]): void {
  const file = catalogCachePath(provider);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ baseURL, fetchedAt: new Date().toISOString(), models }, null, 2) + "\n");
    fs.renameSync(tmp, file);
  } catch {
    // best effort
  }
}

/** The provider's models from its API, or null when it did not answer with a list. */
export async function fetchCatalog(baseURL: string, apiKey: string | undefined, timeoutMs = 10_000): Promise<CatalogModel[] | null> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  try {
    const res = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = await res.json() as unknown;
    if (!Array.isArray((body as { data?: unknown } | null)?.data)) return null;
    return parseCatalog(body);
  } catch {
    return null;
  }
}
