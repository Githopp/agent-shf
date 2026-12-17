/** A settings provider with `fetchModels: true`: its API lists the models,
 *  only the ones settings name are offered, and /models enables or disables
 *  them in settings.json. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DRIVER = fileURLToPath(new URL("../fixtures/model-catalog-driver.ts", import.meta.url));

interface Offered { id: string; contextWindow?: number; modalities?: string[]; reasoningLevels?: string[] }
interface Catalog { provider: string; fetched: boolean; models: string[] }
interface DriverResult {
  before: { offered: Offered[]; catalog: Catalog[] };
  after: { offered: Offered[]; catalog: Catalog[] };
  cache: { exists: boolean; sameURL?: string[]; otherURL: unknown };
  enabled: { settings: string[]; offered: string[] };
  disabled: { settings: string[]; offered: string[] };
  auth: string;
  infos: string[];
  errors: string[];
}

async function run(): Promise<DriverResult> {
  const home = mkdtempSync(join(tmpdir(), "agent-sh-fetch-models-"));
  try {
    return await new Promise<DriverResult>((resolve, reject) => {
      const child = spawn("node", ["--import", "tsx", DRIVER], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          AGENT_SH_HOME: home,
          AGENT_SH_SKIP_SHELL_ENV: "1",
          OPENROUTER_API_KEY: "",
          OPENAI_API_KEY: "",
          DEEPSEEK_API_KEY: "",
          OPENAI_BASE_URL: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (c) => { stdout += c.toString(); });
      child.stderr!.on("data", (c) => { stderr += c.toString(); });
      const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          const line = stdout.trim().split(/\r?\n/).pop() ?? "";
          resolve(JSON.parse(line) as DriverResult);
        } catch (err) {
          reject(new Error(`driver output not JSON. exit=${code} stdout=${stdout} stderr=${stderr} err=${(err as Error).message}`));
        }
      });
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("fetchModels: the API's models wait disabled; settings and /models enable them", async () => {
  const r = await run();

  // Before the API answers, the enabled model is offered as settings name it.
  assert.deepEqual(r.before.offered, [{ id: "beta-latest" }]);
  assert.deepEqual(r.before.catalog, [{ provider: "mist", fetched: false, models: [] }]);

  // After: still only the enabled one (named by its alias), now with what
  // the API says it can do; the rest of the list is there, disabled.
  assert.deepEqual(r.after.offered, [{
    id: "beta-latest", contextWindow: 262144, modalities: ["text", "image"], reasoningLevels: ["off", "high"],
  }]);
  assert.deepEqual(r.after.catalog, [{ provider: "mist", fetched: true, models: ["+beta-2501", "-gamma"] }]);
  assert.equal(r.auth, "Bearer sk-test");

  // The list is kept for the next start, for the same endpoint only.
  assert.equal(r.cache.exists, true);
  assert.deepEqual(r.cache.sameURL, ["beta-2501", "gamma"]);
  assert.equal(r.cache.otherURL, null);

  // /models mist gamma enables gamma in settings.json, and it is offered.
  assert.deepEqual(r.enabled.settings, ["beta-latest", "gamma"]);
  assert.deepEqual(r.enabled.offered, ["beta-latest", "gamma"]);
  // The model's own id disables it when settings name it by an alias.
  assert.deepEqual(r.disabled.settings, ["gamma"]);
  assert.deepEqual(r.disabled.offered, ["gamma"]);
  assert.ok(r.infos.includes("mist/gamma: enabled"));
  // The key pinned to it is named: it cannot switch to the model any more.
  assert.ok(r.infos.includes("mist/beta-2501: disabled; # still names it and cannot switch to it while it is off"));

  // A model the API does not list for ash (no chat) cannot be enabled.
  assert.deepEqual(r.errors, ["mist lists no model embed"]);
  // /models mist lists the catalog with each model's state.
  assert.equal(r.infos.at(-1), "mist\n  ○ beta-2501  disabled · 262k · image · think off/high\n  ● gamma  enabled · 131k");

  // /settings models: the same lists and the same command, and a row that
  // says how many each provider enables.
  assert.equal(r.section.description, "mist 1 of 2 — the models the model picker offers");
  assert.deepEqual(r.section.providers, [{ value: "mist", description: "1 of 2 enabled" }]);
  assert.deepEqual(r.section.models, ["beta-2501", "gamma"]);
  assert.equal(r.section.sameAsModels, true);
});
