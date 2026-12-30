/**
 * Mode resolution is deferred to `core:extensions-loaded` so a persisted
 * `defaultProvider: "openrouter"` doesn't lose to a cold-start race.
 */
import "./events.js";
import type { ExtensionContext } from "../shell/host-types.js";
import type { AgentContext, Model, ModelEndpoint, AgentSurface, ProviderRegistration } from "../agent/host-types.js";
import type { AppConfig } from "../shell/host-types.js";
import { AgentLoop, type AgentSnapshot } from "./agent-loop.js";
import { LlmClient } from "./llm-client.js";
import { attachAgentSurface } from "./surface.js";
import { bindLlmClient } from "./llm-binding.js";
import {
  getSettings,
  globalSettingsService,
  type JailSettings,
  type SettingsService,
  type ResolvedProvider,
} from "../core/settings.js";
import { resolveApiKey } from "../cli/auth/keys.js";
import { discoverSkills } from "./skills.js";
import activateOpenrouter from "./providers/openrouter.js";
import activateOpenai from "./providers/openai.js";
import activateOpenaiCompatible from "./providers/openai-compatible.js";
import activateDeepseek from "./providers/deepseek.js";
import activateOllama from "./providers/ollama.js";
import activateZaiCodingPlan from "./providers/zai-coding-plan.js";
import activateOpencode from "./providers/opencode.js";
import { findBash } from "../utils/executor.js";
import { bubblewrapReadOnlyArgs, getReadOnlySandbox } from "./read-only-sandbox.js";
import { getJailTools } from "./jail.js";
import { jailInstructionsFor, jailSpawn, type JailSpawnRequest } from "./jail-harness.js";
import { createBashTool } from "./tools/bash.js";
import { createPwshTool } from "./tools/pwsh.js";
import { createReadFileTool, type FileReadCache } from "./tools/read-file.js";
import { createWriteFileTool } from "./tools/write-file.js";
import { createEditFileTool } from "./tools/edit-file.js";
import { createGrepTool } from "./tools/grep.js";
import { createGlobTool } from "./tools/glob.js";
import { createLsTool } from "./tools/ls.js";
import { createListSkillsTool } from "./tools/list-skills.js";
import { normalizeReasoningLevels } from "../core/reasoning-levels.js";
import { fetchCatalog, findCatalogModel, readCatalogCache, writeCatalogCache, type CatalogModel } from "./providers/model-catalog.js";

/** How long the start waits for the model list of a provider that has no model
 *  without it. A local server answers, or refuses, in milliseconds. */
const CATALOG_WAIT_MS = 5000;

/** The OpenAI SDK silently defaults an empty baseURL to api.openai.com, so a
 *  provider with a key but no endpoint would misroute its key there. `openai`
 *  is exempt: that default is its endpoint. */
function usableProvider(p: ResolvedProvider | null | undefined): boolean {
  return !!p?.apiKey && (!!p.baseURL || p.id === "openai");
}

type ModelCap = { reasoning?: boolean; contextWindow?: number; maxTokens?: number; echoReasoning?: boolean; modalities?: ("text" | "image")[]; reasoningLevels?: string[] };

function defaultReasoningBuilder(level: string): Record<string, unknown> {
  if (level === "off") return {};
  return { reasoning_effort: level === "xhigh" ? "high" : level };
}

/** For models that declare their levels: the level is already valid, send it as is. */
function declaredReasoningBuilder(level: string): Record<string, unknown> {
  return level === "off" ? {} : { reasoning_effort: level };
}

function defaultCacheTokens(usage: Record<string, unknown>): number | undefined {
  const details = usage.prompt_tokens_details as { cached_tokens?: number } | undefined;
  return typeof details?.cached_tokens === "number" ? details.cached_tokens : undefined;
}

function mergeCaps(
  settingsCaps: Map<string, ModelCap> | undefined,
  payloadCaps: Map<string, ModelCap>,
  modelIds: string[],
): Map<string, ModelCap> | undefined {
  if (!settingsCaps) return payloadCaps.size > 0 ? payloadCaps : undefined;
  const out = new Map<string, ModelCap>();
  for (const id of modelIds) {
    const s = settingsCaps.get(id);
    const p = payloadCaps.get(id);
    if (!s && !p) continue;
    out.set(id, {
      reasoning: s?.reasoning ?? p?.reasoning,
      contextWindow: s?.contextWindow ?? p?.contextWindow,
      maxTokens: s?.maxTokens ?? p?.maxTokens,
      echoReasoning: s?.echoReasoning ?? p?.echoReasoning,
      modalities: s?.modalities ?? p?.modalities,
      reasoningLevels: s?.reasoningLevels ?? p?.reasoningLevels,
    });
  }
  return out.size > 0 ? out : undefined;
}

/** What the catalog says about each enabled model, found by its id or an alias. */
function catalogCaps(catalog: CatalogModel[], modelIds: string[]): Map<string, ModelCap> {
  const out = new Map<string, ModelCap>();
  for (const id of modelIds) {
    const m = findCatalogModel(catalog, id);
    if (m) out.set(id, { reasoning: m.reasoning, contextWindow: m.contextWindow, modalities: m.modalities, reasoningLevels: m.reasoningLevels });
  }
  return out;
}

function splitRegistration(p: ProviderRegistration): { ids: string[]; caps: Map<string, ModelCap> } {
  const raw = p.models ?? (p.defaultModel ? [p.defaultModel] : []);
  const ids: string[] = [];
  const caps = new Map<string, ModelCap>();
  for (const m of raw) {
    if (typeof m === "string") {
      ids.push(m);
    } else {
      ids.push(m.id);
      caps.set(m.id, { reasoning: m.reasoning, contextWindow: m.contextWindow, maxTokens: m.maxTokens, echoReasoning: m.echoReasoning, modalities: m.modalities, reasoningLevels: normalizeReasoningLevels(m.reasoningLevels) });
    }
  }
  return { ids, caps };
}

export default function agentBackend(ctx: ExtensionContext): void {
  const { bus } = ctx;
  const config: AppConfig = ctx.call("config:get-app-config") ?? {};
  const settingsService: SettingsService = ctx.call("config:settings") ?? config.settingsService ?? config.settings ?? globalSettingsService;
  const persistedModelFor = (providerName: string | undefined): string | undefined =>
    providerName ? settingsService.get().providers?.[providerName]?.defaultModel : undefined;

  // Settings overlay — fields here win over contributing extensions' payloads.
  const settingsProviders = new Map<string, ResolvedProvider>();

  // What the API of each `fetchModels` provider lists: the cached list until
  // this run's fetch answers. It only says what each model can do and what
  // there is to enable; the provider's `models` setting is what is offered.
  const catalogs = new Map<string, { baseURL: string; models: CatalogModel[] }>();
  /** provider + baseURL fetched (or being fetched) in this run. */
  const fetchedCatalogs = new Set<string>();
  const loadCatalogs = () => {
    for (const [id, p] of settingsProviders) {
      if (!p.fetchModels || !p.baseURL) continue;
      const baseURL = p.baseURL;
      if (catalogs.get(id)?.baseURL !== baseURL) {
        const cached = readCatalogCache(id, baseURL);
        if (cached) catalogs.set(id, { baseURL, models: cached });
        else catalogs.delete(id);
      }
      const key = `${id}\n${baseURL}`;
      if (!p.apiKey || fetchedCatalogs.has(key)) continue;
      fetchedCatalogs.add(key);
      fetchCatalog(baseURL, p.apiKey).then((models) => {
        if (!models) return;
        writeCatalogCache(id, baseURL, models);
        if (settingsProviders.get(id)?.baseURL !== baseURL) return;
        catalogs.set(id, { baseURL, models });
        bus.emit("agent:providers:changed", {});
      }, () => {});
    }
  };

  const refreshSettingsProviders = () => {
    settingsProviders.clear();
    for (const name of settingsService.getProviderNames()) {
      const p = settingsService.resolveProvider(name);
      if (p) settingsProviders.set(name, p);
    }
    loadCatalogs();
  };
  refreshSettingsProviders();

  const providerHooks = new Map<string, {
    reasoningParams?: (level: string, model?: string) => Record<string, unknown>;
    cacheTokens?: (usage: Record<string, unknown>) => number | undefined;
    requestHeaders?: (info: { sessionId?: string }) => Record<string, string>;
  }>();

  // Bakes model id so ModelEndpoint.buildReasoningParams keeps its (level) signature.
  const bindReasoning = (shapeId: string, model: string, declared: boolean) => {
    const hook = providerHooks.get(shapeId)?.reasoningParams;
    if (hook) return (level: string) => hook(level, model);
    return declared ? declaredReasoningBuilder : defaultReasoningBuilder;
  };

  const bindCacheTokens = (shapeId: string) =>
    providerHooks.get(shapeId)?.cacheTokens ?? defaultCacheTokens;

  const bindRequestHeaders = (shapeId: string) =>
    providerHooks.get(shapeId)?.requestHeaders;

  const agentSurface = attachAgentSurface(ctx);

  ctx.define("provider:resolve-api-key", (id: string) => resolveApiKey(id));

  // Core tools register at activate — before extensions load — so
  // extensions that look them up at activate time (e.g. scheme.ts) find them.
  const fileReadCache: FileReadCache = new Map();
  ctx.define("agent:file-read-cache", () => fileReadCache);
  const getCwd = () => ctx.call("cwd") as string;
  const getEnv = () => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    return env;
  };
  if (findBash() !== null) {
    agentSurface.registerTool(createBashTool({ getCwd, getEnv, bus }));
  }
  if (process.platform === "win32") {
    agentSurface.registerTool(createPwshTool({ getCwd, getEnv, bus }));
  }
  agentSurface.registerTool(createReadFileTool(getCwd, fileReadCache));
  agentSurface.registerTool(createWriteFileTool(getCwd));
  agentSurface.registerTool(createEditFileTool(getCwd));
  agentSurface.registerTool(createGrepTool(getCwd));
  agentSurface.registerTool(createGlobTool(getCwd));
  agentSurface.registerTool(createLsTool(getCwd));
  agentSurface.registerTool(createListSkillsTool(getCwd));

  let resolvedProviders = new Map<string, ResolvedProvider>();

  const resolveWithSettings = (id: string, p: ProviderRegistration | null): ResolvedProvider => {
    const s = settingsProviders.get(id);
    const { ids: payloadIds, caps: payloadCaps } = p ? splitRegistration(p) : { ids: [], caps: new Map<string, ModelCap>() };
    const fallbackIds = s?.models ?? (s?.defaultModel ? [s.defaultModel] : []);
    // A fetchModels provider offers what settings enable (`models`, else its
    // defaultModel), never the whole list its API answers with.
    const modelIds = s?.fetchModels
      ? fallbackIds
      : s?.modelsExplicit && s.models.length > 0
      ? s.models
      : payloadIds.length > 0 ? payloadIds : fallbackIds;
    const catalog = s?.fetchModels ? catalogs.get(id)?.models : undefined;
    return {
      id,
      // keys.json fallback for settings-only providers (auth login)
      apiKey: s?.apiKey ?? p?.apiKey ?? resolveApiKey(id).key ?? undefined,
      baseURL: s?.baseURL ?? p?.baseURL,
      defaultModel: s?.defaultModel ?? p?.defaultModel ?? modelIds[0],
      models: modelIds,
      modelsExplicit: s?.modelsExplicit ?? false,
      contextWindow: s?.contextWindow,
      supportsReasoningEffort: s?.supportsReasoningEffort ?? p?.supportsReasoningEffort,
      modelCapabilities: mergeCaps(s?.modelCapabilities, catalog ? catalogCaps(catalog, modelIds) : payloadCaps, modelIds),
      reasoningShape: s?.reasoningShape,
      reasoningLevels: s?.reasoningLevels ?? normalizeReasoningLevels(p?.reasoningLevels),
    };
  };

  const computeResolvedProviders = (): Map<string, ResolvedProvider> => {
    const out = new Map<string, ResolvedProvider>();
    // Last contribution per id wins (openrouter's catalog-refresh replaces
    // its curated default).
    const { providers } = bus.emitPipe("agent:providers", { providers: [] as ProviderRegistration[] });
    const byId = new Map<string, ProviderRegistration>();
    for (const p of providers) byId.set(p.id, p);
    for (const [id, p] of byId) out.set(id, resolveWithSettings(id, p));
    for (const [id] of settingsProviders) {
      if (out.has(id)) continue;
      out.set(id, resolveWithSettings(id, null));
    }
    return out;
  };

  const buildModels = (): Model[] => {
    const out: Model[] = [];
    for (const [id, p] of resolvedProviders) {
      if (!p.apiKey) continue;
      if (!usableProvider(p)) continue;
      for (const model of p.models) {
        const mc = p.modelCapabilities?.get(model);
        out.push({
          id: model,
          provider: id,
          contextWindow: mc?.contextWindow ?? p.contextWindow,
          maxTokens: mc?.maxTokens ?? (mc?.contextWindow ? Math.min(Math.floor(mc.contextWindow * 0.4), 65536) : undefined),
          reasoning: mc?.reasoning,
          supportsReasoningEffort: p.supportsReasoningEffort,
          echoReasoning: mc?.echoReasoning,
          modalities: mc?.modalities,
          reasoningLevels: mc?.reasoningLevels ?? p.reasoningLevels,
        });
      }
    }
    return out;
  };

  const resolveEndpoint = (providerId: string, modelId: string): ModelEndpoint | undefined => {
    const p = resolvedProviders.get(providerId);
    if (!p?.apiKey) return undefined;
    const shapeId = p.reasoningShape ?? providerId;
    return {
      apiKey: p.apiKey,
      baseURL: p.baseURL,
      buildReasoningParams: bindReasoning(shapeId, modelId, !!(p.modelCapabilities?.get(modelId)?.reasoningLevels ?? p.reasoningLevels)),
      extractCachedTokens: bindCacheTokens(shapeId),
      buildRequestHeaders: bindRequestHeaders(shapeId),
    };
  };

  ctx.define("agent:get-models", () => buildModels());

  /** Each fetchModels provider's catalog, every model marked enabled when
   *  the provider's `models` names it (by its id or an alias). */
  const catalogView = (): CatalogView[] => [...settingsProviders.values()]
    .filter((p) => p.fetchModels)
    .map((p) => {
      const models = catalogs.get(p.id)?.models ?? [];
      const enabled = new Set(p.models);
      return {
        provider: p.id,
        fetched: catalogs.has(p.id),
        models: models.map((m) => ({ ...m, enabled: [m.id, ...m.aliases].some((id) => enabled.has(id)) })),
        unlisted: p.models.filter((id) => !findCatalogModel(models, id)),
      };
    });
  ctx.define("agent:model-catalog", () => catalogView());

  /** Enable a catalog model (add it to the provider's `models` in
   *  settings.json) or disable it (take it out). */
  const toggleCatalogModel = (provider: string, id: string): void => {
    const view = catalogView().find((v) => v.provider === provider);
    if (!view) {
      bus.emit("ui:error", { message: `${provider} does not fetch its models (set "fetchModels": true on it in settings.json)` });
      return;
    }
    const model = findCatalogModel(view.models, id);
    const names = model ? [model.id, ...model.aliases] : [id];
    const raw = settingsService.get().providers?.[provider];
    const entries = raw?.models ?? (raw?.defaultModel ? [raw.defaultModel] : []);
    const named = (e: string | { id: string }) => names.includes(typeof e === "string" ? e : e.id);
    const enabled = entries.some(named);
    if (!enabled && !model) {
      bus.emit("ui:error", { message: `${provider} lists no model ${id}${view.fetched ? "" : " (its list has not been fetched yet)"}` });
      return;
    }
    const next = enabled ? entries.filter((e) => !named(e)) : [...entries, id];
    if (settingsService.update({ providers: { [provider]: { models: next } } }) === false) {
      bus.emit("ui:error", { message: `settings.json could not be written; ${provider}/${id} stays ${enabled ? "enabled" : "disabled"}` });
      return;
    }
    bus.emit("agent:providers:changed", {});
    const modes = Object.entries(settingsService.get().agentModes ?? {})
      .filter(([, m]) => typeof m === "object" && m !== null && m.provider === provider && !!m.model && names.includes(m.model))
      .map(([key]) => key);
    const pinned = enabled && modes.length > 0 ? `; ${modes.join(" ")} still name${modes.length === 1 ? "s" : ""} it and cannot switch to it while it is off` : "";
    bus.emit("ui:info", { message: `${provider}/${id}: ${enabled ? "disabled" : "enabled"}${pinned}` });
  };
  ctx.define("agent:resolve-endpoint", ({ provider, id }: { provider: string; id: string }) => resolveEndpoint(provider, id));

  // Reconfigured at core:extensions-loaded; start() gates on `resolved`.
  const llmClient = new LlmClient({ apiKey: "not-configured", model: "not-configured" });
  bindLlmClient(ctx, llmClient);

  let resolved = false;
  // Gates late-reconcile so config:switch-model doesn't misroute under a non-ash backend.
  let ashActive = false;
  let agentLoop: AgentLoop | null = null;
  // What ash was talking about when another backend took over (see kill/start).
  let keptConversation: AgentSnapshot | null = null;
  let loadedExtensionNames: string[] = [];

  bus.on("agent:providers:changed", () => {
    refreshSettingsProviders();
    resolvedProviders = computeResolvedProviders();
    if (!resolved) return;
    bus.emit("agent:models-changed", {});
    if (!ashActive) return;
    if (buildModels().some((m) => m.id === llmClient.model)) return;
    const pendingProvider = settingsService.get().defaultProvider;
    if (!pendingProvider) return;
    const p = resolvedProviders.get(pendingProvider);
    if (!p) return;
    const pendingModel = persistedModelFor(pendingProvider);
    if (pendingModel && p.models.includes(pendingModel) && llmClient.model !== pendingModel) {
      bus.emit("config:switch-model", { id: pendingModel, provider: pendingProvider });
    }
  });

  bus.on("provider:configure", ({ id, reasoningParams, cacheTokens, requestHeaders }) => {
    const prev = providerHooks.get(id) ?? {};
    if (reasoningParams !== undefined) prev.reasoningParams = reasoningParams;
    if (cacheTokens !== undefined) prev.cacheTokens = cacheTokens;
    if (requestHeaders !== undefined) prev.requestHeaders = requestHeaders;
    providerHooks.set(id, prev);
  });

  /** Resolves when ash can choose its first model: at once, unless the start
   *  depends on a list that a provider still fetches (see
   *  ProviderRegistration.loading). A server that does not answer holds the
   *  start up for CATALOG_WAIT_MS at most. */
  ctx.define("agent:providers-ready", async (): Promise<void> => {
    if (config.apiKey) return;
    const loading = new Map<Promise<void>, string>();
    for (const { id, loading: list } of bus.emitPipe("agent:providers", { providers: [] as ProviderRegistration[] }).providers) {
      if (!list) continue;
      const done: Promise<void> = list.then(() => {}, () => {}).then(() => { loading.delete(done); });
      loading.set(done, id);
    }
    const wanted = config.provider ?? settingsService.get().defaultProvider;
    const model = config.model;
    const hasModel = (p: ResolvedProvider | undefined): boolean =>
      usableProvider(p) && !!(persistedModelFor(p!.id) ?? p!.defaultModel ?? p!.models[0]);
    const canStart = (): boolean => {
      const providers = computeResolvedProviders();
      const own = wanted ? providers.get(wanted) : undefined;
      if (usableProvider(own) && (model || hasModel(own))) return true;
      if (model && !config.provider) {
        return [...providers.values()].some((p) => usableProvider(p) && (p.defaultModel === model || p.models.includes(model)));
      }
      if (wanted && [...loading.values()].includes(wanted)) return false;
      return [...providers.values()].some(hasModel);
    };
    let timer: NodeJS.Timeout | undefined;
    let late = false;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => { late = true; resolve(); }, CATALOG_WAIT_MS);
    });
    while (loading.size > 0 && !late && !canStart()) {
      await Promise.race([timeout, ...loading.keys()]);
    }
    clearTimeout(timer);
  });

  bus.on("core:extensions-loaded", ({ names }) => {
    loadedExtensionNames = names;
    registerModelsCommand();
    resolvedProviders = computeResolvedProviders();

    const settings = settingsService.get();

    let providerName: string | undefined = config.provider ?? settings.defaultProvider;
    // `--model X` alone: prefer a provider that actually offers X over the default.
    if (!config.provider && config.model && !config.apiKey) {
      const model = config.model;
      const offers = (p: ResolvedProvider | undefined) =>
        usableProvider(p) && (p!.defaultModel === model || p!.models.includes(model));
      if (!offers(providerName ? resolvedProviders.get(providerName) : undefined)) {
        providerName = [...resolvedProviders].find(([, p]) => offers(p))?.[0] ?? providerName;
      }
    }
    let activeProvider = providerName ? resolvedProviders.get(providerName) ?? null : null;
    // config.model belongs to the requested provider; a fallback uses its own model.
    const requestedProvider = providerName;
    const startupModel = (p: ResolvedProvider | null | undefined): string | undefined =>
      (requestedProvider === p?.id ? config.model : undefined)
      ?? persistedModelFor(p?.id) ?? p?.defaultModel ?? p?.models[0];
    const startable = (p: ResolvedProvider | null | undefined) => usableProvider(p) && !!startupModel(p);

    // Inline CLI credentials carry their own endpoint, so they skip the
    // usable-provider fallback that registry-driven selection needs.
    if (!config.apiKey) {
      if (!providerName) {
        const first = [...resolvedProviders].find(([, p]) => startable(p));
        providerName = first?.[0];
        activeProvider = first?.[1] ?? null;
      } else if (!startable(activeProvider)) {
        const reason = !activeProvider ? "is not registered"
          : !activeProvider.apiKey ? "has no API key configured"
          : !usableProvider(activeProvider) ? "has no endpoint configured"
          : "has no model configured";
        const next = [...resolvedProviders].find(([, p]) => startable(p));
        if (next) {
          bus.emit("ui:error", { message: `Provider "${providerName}" ${reason}; falling back to "${next[0]}".` });
          providerName = next[0];
          activeProvider = next[1];
        } else {
          bus.emit("ui:error", { message: `Provider "${providerName}" ${reason}, and no other configured provider has both an API key and an endpoint. Run \`agent-sh auth\` to configure one.` });
          return;
        }
      }
    }

    // Persisted defaultModel wins over openrouter's hardcoded DEFAULT_MODELS[0].
    const effectiveApiKey = config.apiKey ?? activeProvider?.apiKey;
    const effectiveBaseURL = config.baseURL ?? activeProvider?.baseURL;
    const effectiveModel = (config.apiKey ? config.model : undefined) ?? startupModel(activeProvider);

    // No provider → don't register ash; let another backend own activation.
    if (!effectiveApiKey || !effectiveModel) return;

    const foundModel = buildModels().find(
      (m) => m.id === effectiveModel && (!activeProvider || m.provider === activeProvider.id),
    );
    // Stub when openrouter's async catalog hasn't returned yet; reconciled
    // later via agent:providers:changed → config:switch-model.
    const initialModel: Model = foundModel ?? {
      id: effectiveModel,
      provider: activeProvider?.id ?? providerName ?? "custom",
      supportsReasoningEffort: activeProvider?.supportsReasoningEffort,
    };

    llmClient.reconfigure({ apiKey: effectiveApiKey, baseURL: effectiveBaseURL, model: effectiveModel, requestBody: settings.providers?.[initialModel.provider]?.requestBody });
    resolved = true;

    bus.emit("agent:register-backend", {
      name: "ash",
      // A jail needs bubblewrap that can build one (probed on first ask).
      capabilities: {
        readOnly: true, terminalOnly: true, systemPrompt: true,
        get jail() { return getJailTools() !== null; },
      },
      models: () => ((ctx.call("agent:get-models") as Model[] | undefined) ?? [])
        .map(({ id, provider, label, reasoningLevels }) => ({ id, provider, label, reasoningLevels })),
      thinkingPerQuery: true,
      kill: () => {
        ashActive = false;
        bus.emit("command:unregister", { name: "/compact" });
        bus.emit("command:unregister", { name: "/context" });
        // Answering a key on another backend must not cost ash its
        // conversation: keep it, and start() hands it back. A run in flight
        // has no settled conversation to keep.
        try {
          keptConversation = agentLoop?.snapshot() ?? null;
        } catch {
          keptConversation = null;
        }
        agentLoop?.kill();
        agentLoop = null;
      },
      start: async () => {
        agentLoop = new AgentLoop({
          bus,
          llmClient,
          handlers: { define: ctx.define, advise: ctx.advise, call: ctx.call, list: ctx.list, hasBase: ctx.hasBase },
          initialModel,
          compositor: ctx.shell?.compositor,
          instanceId: ctx.instanceId,
          // The CLI's main loop saves the conversation tree for resume;
          // child hosts (ashEngine) leave it off.
          saveConversations: true,
        });
        agentLoop.wire();
        // Back from another backend: carry on where the last conversation stopped.
        if (keptConversation) {
          try {
            agentLoop.restore(keptConversation);
          } catch {
            // A snapshot the new loop cannot take: start empty, as before.
          }
          keptConversation = null;
        }
        ashActive = true;
        bus.emit("command:register", {
          name: "/compact",
          description: "Compact now, or: off | on | threshold <0..1> | status",
          handler: (args: string) => {
            const trimmed = args.trim();
            if (!trimmed) {
              bus.emit("agent:compact-request", {});
              return;
            }
            const [sub, ...rest] = trimmed.split(/\s+/);
            if (sub === "off" || sub === "on") {
              settingsService.setSessionOverlay({ autoCompact: sub === "on" });
              bus.emit("ui:info", { message: `auto-compact: ${sub} (session)` });
              return;
            }
            if (sub === "threshold") {
              const raw = rest[0];
              const n = Number(raw);
              if (!raw || !Number.isFinite(n) || n < 0 || n > 1) {
                bus.emit("ui:error", { message: "usage: /compact threshold <0.0..1.0>" });
                return;
              }
              settingsService.setSessionOverlay({ autoCompactThreshold: n });
              bus.emit("ui:info", { message: `auto-compact threshold: ${n} (session)` });
              return;
            }
            if (sub === "reset") {
              settingsService.clearSessionOverlay("autoCompact", "autoCompactThreshold");
              bus.emit("ui:info", { message: "auto-compact: session overrides cleared" });
              return;
            }
            if (sub === "status") {
              const s = settingsService.get();
              const enabledSrc = settingsService.getSettingSource("autoCompact");
              const thSrc = settingsService.getSettingSource("autoCompactThreshold");
              bus.emit("ui:info", {
                message:
                  `auto-compact: ${s.autoCompact ? "on" : "off"} (${enabledSrc}), ` +
                  `threshold: ${s.autoCompactThreshold} (${thSrc})`,
              });
              return;
            }
            bus.emit("ui:error", {
              message: `unknown subcommand: ${sub}. usage: /compact [off|on|threshold <0..1>|reset|status]`,
            });
          },
        });
        bus.emit("command:register", {
          name: "/context",
          description: "Show context budget usage",
          handler: () => {
            const stats = bus.emitPipe("context:get-stats", {
              activeTokens: 0,
              totalTokens: 0,
              budgetTokens: 0,
            });
            const pct = stats.budgetTokens > 0
              ? Math.round((stats.activeTokens / stats.budgetTokens) * 100)
              : 0;
            bus.emit("ui:info", {
              message: `Active context: ~${stats.activeTokens.toLocaleString()} tokens / ${stats.budgetTokens.toLocaleString()} budget (${pct}%)`,
            });
          },
        });
      },
    });
  });

  const describeModel = (m: CatalogModel & { enabled: boolean }): string => {
    const k = (n: number) => n >= 1_000_000 ? `${Math.round(n / 104_857.6) / 10}M` : `${Math.round(n / 1000)}k`;
    return [
      m.enabled ? "enabled" : "disabled",
      m.contextWindow ? k(m.contextWindow) : "",
      m.modalities?.includes("image") ? "image" : "",
      m.reasoningLevels ? `think ${m.reasoningLevels.join("/")}` : m.reasoning ? "think" : "",
    ].filter(Boolean).join(" · ");
  };

  /** /models and /settings models: a provider, then its models. */
  const modelsMenu = (words: string[]) => {
    const views = catalogView();
    if (words.length === 0) {
      return views.map((v) => ({
        value: v.provider,
        description: v.fetched
          ? `${v.models.filter((m) => m.enabled).length} of ${v.models.length} enabled`
          : "not fetched yet",
      }));
    }
    const view = words.length === 1 ? views.find((v) => v.provider === words[0]) : undefined;
    return view?.models.map((m) => ({ value: m.id, description: describeModel(m) })) ?? [];
  };

  /** The `models` row of /settings: each fetching provider, how many it enables. */
  const modelsSummary = (): string => {
    const views = catalogView();
    if (views.length === 0) return 'none: no provider fetches its models ("fetchModels": true in settings.json)';
    const each = views.map((v) => v.fetched
      ? `${v.provider} ${v.models.filter((m) => m.enabled).length} of ${v.models.length}`
      : `${v.provider} not fetched yet`);
    return `${each.join(" · ")} — the models the model picker offers`;
  };

  /** /models and /settings models: a provider and a model switch that model
   *  on or off; a provider alone, or nothing, lists the models. */
  const modelsCommand = (args: string): void => {
    const [provider, id] = args.trim().split(/\s+/).filter(Boolean);
    if (provider && id) {
      toggleCatalogModel(provider, id);
      return;
    }
    const views = catalogView().filter((v) => !provider || v.provider === provider);
    if (views.length === 0) {
      bus.emit("ui:info", { message: provider
        ? `${provider} does not fetch its models (set "fetchModels": true on it in settings.json)`
        : 'No provider fetches its models: set "fetchModels": true on one in settings.json' });
      return;
    }
    const lines: string[] = [];
    for (const v of views) {
      lines.push(`${v.provider}${v.fetched ? "" : " (not fetched yet)"}`);
      for (const m of v.models) lines.push(`  ${m.enabled ? "●" : "○"} ${m.id}  ${describeModel(m)}`);
      for (const id of v.unlisted) lines.push(`  ● ${id}  enabled${v.fetched ? " · not in the list the API gave" : ""}`);
    }
    bus.emit("ui:info", { message: lines.join("\n") });
  };

  const registerModelsCommand = () => {
    bus.emit("command:unregister", { name: "/models" });
    bus.emit("command:register", {
      name: "/models",
      description: "The models a fetchModels provider's API lists: <provider> <model> enables or disables one",
      menu: modelsMenu,
      handler: modelsCommand,
    });
    bus.emit("settings:register-section", {
      name: "models",
      order: 60,
      description: modelsSummary,
      menu: modelsMenu,
      handler: modelsCommand,
    });
  };

  bus.on("config:switch-provider", ({ provider: name }) => {
    const p = resolvedProviders.get(name);
    if (!p) {
      bus.emit("ui:error", { message: `Unknown provider: ${name}` });
      return;
    }
    if (!p.apiKey) {
      bus.emit("ui:error", { message: `Provider "${name}" has no API key configured` });
      return;
    }
    if (!p.baseURL && p.id !== "openai") {
      bus.emit("ui:error", { message: `Provider "${name}" has no endpoint configured` });
      return;
    }
    const switchModel = p.defaultModel ?? p.models[0];
    if (!switchModel) {
      bus.emit("ui:error", { message: `Provider "${name}" has no models configured` });
      return;
    }
    llmClient.reconfigure({ apiKey: p.apiKey, baseURL: p.baseURL, model: switchModel, requestBody: settingsService.get().providers?.[p.id]?.requestBody });
    bus.emit("agent:models-changed", {});
    bus.emit("config:switch-model", { id: switchModel, provider: name });
    bus.emit("ui:info", { message: `Switched to ${name} (${switchModel})` });
  });

  bus.onPipe("banner:collect", (e) => {
    if (e.activeBackend && e.activeBackend !== "ash") return e;
    if (loadedExtensionNames.length > 0) {
      e.sections.push({ label: "Extensions", items: [...loadedExtensionNames] });
    }
    const skills = discoverSkills(ctx.call("cwd") ?? process.cwd());
    if (skills.length > 0) {
      e.sections.push({ label: "Skills", items: skills.map((s) => s.name) });
    }
    return e;
  });
}

/** One fetchModels provider's catalog, as /models shows it. */
export interface CatalogView {
  provider: string;
  /** Whether a list is there (cached or fetched in this run). */
  fetched: boolean;
  models: Array<CatalogModel & { enabled: boolean }>;
  /** Enabled ids the catalog does not list. */
  unlisted: string[];
}

export type { AgentBackend } from "./types.js";
export type { ToolDefinition, ToolResult, ToolDisplayInfo } from "./types.js";
export { AgentLoop } from "./agent-loop.js";
export { ToolRegistry } from "./tool-registry.js";
export { runSubagent, type SubagentOptions, type SubagentMessage } from "./subagent.js";

/** Built-in providers register unconditionally so `auth list` can
 *  enumerate them; buildModels() skips entries without an apiKey. */
export function activateAgent(ctx: ExtensionContext): void {
  // Bridged backends (claude-code, …) resolve `agent-sh` from their own
  // node_modules, so they reach the host's sandbox through this handler
  // rather than an import. Returns null when bubblewrap is unusable.
  ctx.define("sandbox:read-only-argv", (command: string, cwd: string): string[] | null => {
    const sandbox = getReadOnlySandbox();
    if (!sandbox) return null;
    return [sandbox.file, ...bubblewrapReadOnlyArgs(command, cwd, findBash() ?? "/bin/sh")];
  });
  // Whether a jail can be built here, and how its web goes out: through
  // pasta, or (pasta missing) on this machine's own network.
  ctx.define("sandbox:jail-status", (): { available: boolean; web: "pasta" | "host" } => {
    const tools = getJailTools();
    return { available: tools !== null, web: tools?.pasta ? "pasta" : "host" };
  });
  // Backends that run whole in a jail (claude-code, ACP agents, pi) start
  // their process through these: the command that runs it in a jail around
  // its cwd (see jail-harness.ts), and what its agent is told.
  const jailSection = (): JailSettings | undefined =>
    ((ctx.call("config:settings") as { get(): { jail?: JailSettings } } | undefined)?.get() ?? getSettings()).jail;
  ctx.define("sandbox:jail-spawn", (req: JailSpawnRequest) => jailSpawn(req, jailSection()));
  ctx.define("sandbox:jail-instructions", (req: Parameters<typeof jailInstructionsFor>[0]) => jailInstructionsFor(req, jailSection()));
  agentBackend(ctx);
  const agentCtx = ctx as AgentContext;
  activateOpenrouter(agentCtx);
  activateOpenai(agentCtx);
  if (process.env.OPENAI_BASE_URL) activateOpenaiCompatible(agentCtx);
  activateDeepseek(agentCtx);
  activateOllama(agentCtx);
  activateZaiCodingPlan(agentCtx);
  activateOpencode(agentCtx);
}
