/** Subprocess driver for tests/agent/settings-fetch-models.test.ts. Serves a
 *  `/models` answer on a local port, writes a settings provider with
 *  `fetchModels: true` that points at it, starts ash, and reports what ash
 *  offers before and after the fetch, the catalog /models shows, the cache,
 *  and what /models <provider> <model> writes to settings.json. */
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createCore } from "../../src/core/index.js";
import { activateAgent, type CatalogView } from "../../src/agent/index.js";
import { reloadSettings } from "../../src/core/settings.js";
import { readCatalogCache } from "../../src/agent/providers/model-catalog.js";
import type { AppConfig } from "../../src/shell/host-types.js";
import type { Model } from "../../src/agent/host-types.js";

const chat = { completion_chat: true, function_calling: true };
const ANSWER = {
  data: [
    { id: "beta-2501", name: "beta-2501", aliases: ["beta-latest"], capabilities: { ...chat, vision: true, reasoning: true }, max_context_length: 262144, reasoning_efforts: ["none", "high"], deprecation: null },
    { id: "beta-latest", name: "beta-2501", aliases: ["beta-2501"], capabilities: { ...chat, vision: true, reasoning: true }, max_context_length: 262144, reasoning_efforts: ["none", "high"], deprecation: null },
    { id: "gamma", name: "gamma", aliases: [], capabilities: { ...chat, vision: false, reasoning: false }, max_context_length: 131072, deprecation: null },
    { id: "embed", name: "embed", aliases: [], capabilities: { completion_chat: false, function_calling: false }, deprecation: null },
  ],
};

async function main() {
  const home = process.env.AGENT_SH_HOME!;
  const settingsPath = join(home, "settings.json");
  const auth: string[] = [];
  const server = createServer((req, res) => {
    auth.push(req.headers.authorization ?? "");
    if (req.url !== "/v1/models") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(ANSWER));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  writeFileSync(settingsPath, JSON.stringify({
    defaultProvider: "mist",
    providers: {
      mist: { apiKey: "sk-test", baseURL, fetchModels: true, defaultModel: "beta-latest", models: ["beta-latest"] },
    },
    agentModes: { "#": { backend: "ash", provider: "mist", model: "beta-latest" } },
  }));
  reloadSettings();

  const core = createCore({} as AppConfig);
  let modelsCommand: ((args: string) => unknown) | undefined;
  core.bus.on("command:register" as never, (cmd: { name: string; handler: (args: string) => unknown }) => {
    if (cmd.name === "/models") modelsCommand = cmd.handler;
  });
  type Section = { name: string; description: () => string; menu: (words: string[]) => Array<{ value: string; description?: string }>; handler: (args: string) => unknown };
  let modelsSection: Section | undefined;
  core.bus.on("settings:register-section" as never, (section: Section) => {
    if (section.name === "models") modelsSection = section;
  });
  const infos: string[] = [];
  core.bus.on("ui:info" as never, ({ message }: { message: string }) => { infos.push(message); });
  const errors: string[] = [];
  core.bus.on("ui:error" as never, ({ message }: { message: string }) => { errors.push(message); });

  const ctx = core.extensionContext({ quit: () => {} });
  activateAgent(ctx);
  core.bus.emit("core:extensions-loaded", { names: [] });

  const offered = () => ((ctx.call("agent:get-models") as Model[]) ?? [])
    .filter((m) => m.provider === "mist")
    .map(({ id, contextWindow, modalities, reasoningLevels }) => ({ id, contextWindow, modalities, reasoningLevels }));
  const catalog = () => (ctx.call("agent:model-catalog") as CatalogView[])
    .map((v) => ({ provider: v.provider, fetched: v.fetched, models: v.models.map((m) => `${m.enabled ? "+" : "-"}${m.id}`) }));

  const before = { offered: offered(), catalog: catalog() };
  for (let i = 0; i < 100 && !catalog()[0]?.fetched; i++) await new Promise((r) => setTimeout(r, 50));
  const after = { offered: offered(), catalog: catalog() };
  const cacheFile = join(home, "cache", "models", "mist.json");
  const cache = {
    exists: existsSync(cacheFile),
    sameURL: readCatalogCache("mist", baseURL)?.map((m) => m.id),
    otherURL: readCatalogCache("mist", "http://elsewhere/v1"),
  };

  const settingsModels = () => JSON.parse(readFileSync(settingsPath, "utf-8")).providers.mist.models;
  modelsCommand?.("mist gamma");
  const enabled = { settings: settingsModels(), offered: offered().map((m) => m.id) };
  // beta-latest is enabled under its alias; the model's own id takes it out.
  modelsCommand?.("mist beta-2501");
  const disabled = { settings: settingsModels(), offered: offered().map((m) => m.id) };
  modelsCommand?.("mist embed");
  modelsCommand?.("mist");
  // /settings models: the same menu and the same command.
  modelsSection?.handler("mist");
  const section = {
    description: modelsSection?.description(),
    providers: modelsSection?.menu([]),
    models: modelsSection?.menu(["mist"]).map((m) => m.value),
    sameAsModels: infos.at(-1) === infos.at(-2),
  };

  server.close();
  process.stdout.write(JSON.stringify({ before, after, cache, enabled, disabled, section, auth: auth[0], infos, errors }) + "\n");
  process.exit(0);
}

main().catch((err) => {
  console.error("driver error:", err);
  process.exit(1);
});

process.on("unhandledRejection", () => {});
