/** Which keys and sign-ins count as "a provider is configured" at startup. */
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// CONFIG_DIR is resolved when settings.ts loads, so the home comes first.
const home = mkdtempSync(join(tmpdir(), "agent-sh-provider-keys-"));
process.env.AGENT_SH_HOME = home;

const { anyProviderConfigured, KNOWN_PROVIDERS, resolveApiKey } = await import("../../src/cli/auth/keys.js");
const { reloadSettings } = await import("../../src/core/settings.js");

const KEY_VARS = [
  "OPENAI_BASE_URL",
  ...KNOWN_PROVIDERS.flatMap((p) => [p.envVar, p.altEnvVar]).filter((v): v is string => !!v),
];

beforeEach(() => {
  for (const name of KEY_VARS) delete process.env[name];
  rmSync(join(home, "settings.json"), { force: true });
  rmSync(join(home, "codex-provider"), { recursive: true, force: true });
  reloadSettings();
});
after(() => rmSync(home, { recursive: true, force: true }));

test("nothing set: no provider is configured", () => {
  assert.equal(anyProviderConfigured(), false);
});

for (const [envVar, provider] of [
  ["OPENCODE_API_KEY", "opencode"],
  ["OLLAMA_API_KEY", "ollama-cloud"],
  ["ZAI_API_KEY", "zai-coding-plan"],
  ["ZHIPU_API_KEY", "zai-coding-plan"],
] as const) {
  test(`${envVar} alone configures ${provider}`, () => {
    process.env[envVar] = "test-not-real";
    assert.equal(anyProviderConfigured(), true);
    assert.deepEqual(resolveApiKey(provider), { key: "test-not-real", source: "env", envVar });
  });
}

function signInToCodex(): void {
  mkdirSync(join(home, "codex-provider"), { recursive: true });
  writeFileSync(join(home, "codex-provider", "auth.json"), JSON.stringify({
    access: "test-access", refresh: "test-refresh", expires: 1, accountId: "test-account",
  }));
}

test("a ChatGPT sign-in alone is a configured provider", () => {
  signInToCodex();
  assert.equal(anyProviderConfigured(), true);
});

test("a ChatGPT sign-in does not count with codex-provider disabled", () => {
  signInToCodex();
  writeFileSync(join(home, "settings.json"), JSON.stringify({ disabledBuiltins: ["codex-provider"] }));
  reloadSettings();
  assert.equal(anyProviderConfigured(), false);
});
