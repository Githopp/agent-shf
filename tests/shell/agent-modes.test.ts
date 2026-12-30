import test from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../../src/core/event-bus.js";
import type { BusEvents } from "../../src/core/event-bus.js";
import { mountAgentModes, modeNeeds, registerAgentModes, resolveAgentModes, resolveCompareSetting, SAFE_TRIGGERS, TERMINAL_EXPLAINER_PROMPT, TERMINAL_HELPER_PROMPT, COMPARE_KEY, COMPARE_MODE_ID } from "../../src/shell/agent-modes.js";
import { modePromptIcon, styledIcon, triggerColour } from "../../src/shell/mode-style.js";
import { palette as p } from "../../src/utils/palette.js";
import { visibleLen } from "../../src/utils/ansi.js";
import type { InputModeConfig, ModePicker } from "../../src/shell/host-types.js";

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

function captureModes() {
  const bus = new EventBus();
  const modes: InputModeConfig[] = [];
  const switches: Array<{ id: string; provider: string; persist?: boolean }> = [];
  const submits: Array<{
    query: string;
    readOnly?: boolean;
    terminalOnly?: boolean;
    thinking?: string;
    agent?: string;
    history?: boolean;
    share?: boolean;
  }> = [];
  /** Queries sent with the built-in terminal-helper (or, terminal-only, the
   *  explainer) prompt; `submits` leaves that prompt out so the other tests
   *  compare only what they are about. */
  const helped: string[] = [];
  const explained: string[] = [];
  /** What the ← picker kept and asked key-setup to save. */
  const saves: Array<BusEvents["agent-modes:save"]> = [];
  bus.on("input-mode:register", (mode) => modes.push(mode));
  bus.on("config:switch-model", (event) => switches.push(event));
  bus.on("agent-modes:save", (event) => saves.push(event));
  bus.on("agent:submit", (event) => {
    const builtin = event.systemPrompt?.text;
    if (builtin === TERMINAL_HELPER_PROMPT || builtin === TERMINAL_EXPLAINER_PROMPT) {
      (builtin === TERMINAL_HELPER_PROMPT ? helped : explained).push(event.query);
      const { systemPrompt: _helper, ...rest } = event;
      submits.push(rest);
    } else {
      submits.push(event);
    }
  });
  return { bus, modes, switches, submits, helped, explained, saves };
}

test("no agentModes setting: > and the built-in ? that explains the terminal", () => {
  const modes = resolveAgentModes({});
  assert.deepEqual(modes.map((mode) => mode.trigger), [">", "?"]);
  assert.equal(modes[0]!.promptIcon, "❯");
  const explain = modes[1]!;
  assert.equal(explain.label, "explain");
  assert.equal(explain.terminalOnly, true);
  assert.equal(explain.history, true);
  assert.equal(explain.indicator, "○");
});

test("the built-in ? gives way to your own ? and turns off with false; an empty entry is no entry", () => {
  const own = resolveAgentModes({ agentModes: { "?": { label: "man", readOnly: true } } });
  assert.deepEqual(own.map((mode) => [mode.trigger, mode.label, mode.terminalOnly]), [[">", "agent", false], ["?", "man", false]]);
  assert.deepEqual(resolveAgentModes({ agentModes: { "?": false } }).map((mode) => mode.trigger), [">"]);
  assert.deepEqual(resolveAgentModes({ agentModes: { "?": ">" } }).map((mode) => [mode.trigger, mode.aliases]), [[">", ["?"]]]);
  assert.deepEqual(resolveAgentModes({ agentModes: { "@": undefined as never } }).map((mode) => mode.trigger), [">", "?"]);
});

test("? on ash: terminal-only with the explainer's instructions, which say it sees only terminal text", () => {
  const h = withBackends({ active: "ash" });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  modes.find((m) => m.trigger === "?")!.onSubmit("what does this error mean", h.bus);
  assert.deepEqual(h.submits, [{ query: "what does this error mean", key: "?", terminalOnly: true }]);
  assert.deepEqual(h.explained, ["what does this error mean"]);
  assert.match(TERMINAL_EXPLAINER_PROMPT, /All you see is the text of the user's terminal/);
  assert.match(TERMINAL_EXPLAINER_PROMPT, /no access to files, folders or a shell/);
});

test("extra triggers are added while > stays available unless explicitly disabled", () => {
  const modes = resolveAgentModes({
    agentModes: {
      '"': { provider: "zai", model: "glm" },
      "'": { provider: "deepseek", model: "deepseek-chat" },
    },
  });
  assert.deepEqual(modes.map((mode) => mode.trigger), [">", '"', "'", "?"]);
  assert.equal(modes.find((mode) => mode.trigger === '"')!.promptIcon, '"');

  const disabled = resolveAgentModes({ agentModes: { ">": false, "?": { readOnly: true } } });
  assert.deepEqual(disabled.map((mode) => mode.trigger), ["?"]);
  assert.equal(disabled[0]!.readOnly, true);
});

test("agentModes entries register input modes, switch models without persisting, and mark read-only runs", () => {
  const h = captureModes();
  registerAgentModes(h.bus, resolveAgentModes({
    agentModes: {
      '"': { provider: "zai", model: "glm" },
      "?": { provider: "deepseek", model: "deepseek-chat", readOnly: true },
    },
  }));

  assert.deepEqual(h.modes.map((mode) => mode.trigger), [">", '"', "?"]);
  assert.equal(h.modes.find((mode) => mode.trigger === ">")!.id, "agent");

  h.modes.find((mode) => mode.trigger === '"')!.onSubmit("use glm", h.bus);
  assert.deepEqual(h.switches, [{ id: "glm", provider: "zai", persist: false }]);
  assert.deepEqual(h.submits, [{ query: "use glm", key: '"' }]);

  h.modes.find((mode) => mode.trigger === "?")!.onSubmit("why did it fail", h.bus);
  assert.deepEqual(h.switches[1], { id: "deepseek-chat", provider: "deepseek", persist: false });
  assert.deepEqual(h.submits[1], { query: "why did it fail", key: "?", readOnly: true, jail: { web: true } });
});

test("a half-configured mode warns but still submits the query", () => {
  const h = captureModes();
  const errors: string[] = [];
  h.bus.on("ui:error", ({ message }) => errors.push(message));
  registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "'": { provider: "deepseek" } },
  }));

  h.modes.find((mode) => mode.trigger === "'")!.onSubmit("hello", h.bus);
  assert.match(errors[0]!, /has no model/);
  assert.deepEqual(h.switches, []);
  assert.deepEqual(h.submits, [{ query: "hello", key: "'" }]);
});

// ── Presets, capabilities, system prompts ──────────────────────────

import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentPresets } from "../../src/shell/agent-modes.js";
import type { BackendCapabilities } from "../../src/core/event-bus.js";

const FULL: BackendCapabilities = { readOnly: true, terminalOnly: true, systemPrompt: true };

/**
 * A fake registry with two backends. Switching a model answers with
 * agent:info like real backends do (ash synchronously, pi later).
 */
function withBackends(opts: {
  active?: string;
  caps?: Record<string, BackendCapabilities>;
  asyncModelSwitch?: boolean;
  rejectModels?: string[];
  /** What each backend lists through backend:models. */
  models?: Record<string, Array<{ id: string; provider: string }>>;
  /** sandbox:jail-status: whether a jail can be built, how its web goes out. */
  jailStatus?: { available: boolean; web: "pasta" | "host" };
  /** What config:get-thinking answers; without it, nobody answers (no
   *  thinking level to show), like a backend whose model has none. */
  thinking?: { level: string; levels: string[]; supported?: boolean };
  /** Registered thinking answers, also while their backend is inactive. */
  backendThinking?: Record<string, { level: string; levels: string[]; supported?: boolean; perQuery?: boolean }>;
  /** What each backend lists through backend:agents. */
  agents?: Record<string, string[]>;
  /** The folder the queries work in (call("cwd")); the tests move it between
   *  queries to see a new conversation. */
  cwd?: string;
} = {}) {
  const h = captureModes();
  const caps = opts.caps ?? { ash: FULL, "claude-code": FULL, pi: {} };
  let active = opts.active ?? "ash";
  let cwd = opts.cwd ?? "/work";
  const activations: string[] = [];
  const errors: string[] = [];
  const refusals: string[] = [];
  /** What each query was sent with: "skip" when its shell history was left out,
   *  "reset" when a new conversation started before it. */
  const history: string[] = [];
  /** The thinking levels the modes set for their own queries. */
  const thinkings: Array<{ level: string; persist?: boolean }> = [];
  h.bus.on("ui:error", ({ message }) => errors.push(message));
  h.bus.on("agent:error", ({ message }) => refusals.push(message));
  h.bus.on("agent:reset-session", () => history.push("reset"));
  h.bus.on("agent:submit", () => history.push("submit"));
  h.bus.on("config:set-thinking", (e) => thinkings.push(e));
  if (opts.thinking) {
    const answer = opts.thinking;
    h.bus.onPipe("config:get-thinking", () => ({
      level: answer.level, levels: answer.levels, supported: answer.supported ?? true,
    }));
  }
  h.bus.on("config:switch-model", ({ id, provider }) => {
    const reply = () => opts.rejectModels?.includes(id)
      ? h.bus.emit("ui:error", { message: `Unknown model: ${provider}:${id}` })
      : h.bus.emit("agent:info", { name: active, version: "t", model: id, provider: provider || undefined });
    if (opts.asyncModelSwitch) setTimeout(reply, 20);
    else reply();
  });
  const call = (name: string, ...args: unknown[]): unknown => {
    if (name === "backend:active") return { name: active, capabilities: caps[active] ?? {} };
    if (name === "backend:activate") {
      const target = args[0] as string;
      if (!(target in caps)) return Promise.resolve(false);
      activations.push(target);
      active = target;
      return Promise.resolve(true);
    }
    if (name === "backend:models") return opts.models?.[args[0] as string] ?? [];
    if (name === "backend:thinking") return opts.backendThinking?.[args[0] as string];
    if (name === "backend:agents") return opts.agents?.[args[0] as string] ?? [];
    if (name === "backend:capabilities") return caps[args[0] as string] ?? null;
    if (name === "shell:skip-history-once") history.push("skip");
    if (name === "sandbox:jail-status") return opts.jailStatus ?? null;
    if (name === "cwd") return cwd;
    return undefined;
  };
  return {
    ...h, call, activations, errors, refusals, history, thinkings,
    get active() { return active; },
    get cwd() { return cwd; },
    set cwd(folder: string) { cwd = folder; },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 60));

const PRESETS = [
  { label: "claude opus", backend: "claude-code", model: "opus" },
  { label: "strata qwen", backend: "ash", provider: "strata", model: "qwen" },
  { label: "pi deepseek", backend: "pi", model: "deepseek-chat" },
];

test("agentPresets: entries need a unique label and a backend or model", () => {
  const presets = resolveAgentPresets({
    agentPresets: [
      { label: "a", backend: "ash" },
      { label: "", model: "x" },
      { label: "b" },
      { label: "a", model: "dup" },
      { label: " c ", model: "m" },
    ] as never,
  });
  assert.deepEqual(presets.map((p) => p.label), ["a", "c"]);
});

test("↑/↓ cycles presets in unpinned modes, starting from the one matching the active backend/model", async () => {
  const h = withBackends({ active: "ash" });
  // The backend announced itself before the shell registered its modes.
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: PRESETS,
    call: h.call,
    initialIdentity: { name: "ash", model: "qwen", provider: "strata" },
  });

  assert.match(agent!.promptInfo!()!, /strata qwen/);
  assert.equal(agent!.onArrow!(1), true);
  assert.match(agent!.promptInfo!()!, /pi deepseek/);
  agent!.onArrow!(1);
  assert.match(agent!.promptInfo!()!, /claude opus/, "wraps around");
  agent!.onArrow!(-1);
  assert.match(agent!.promptInfo!()!, /pi deepseek/);
  agent!.onArrow!(-1);
  agent!.onArrow!(-1);

  // claude opus: switch backend (not persisted), then model, then submit.
  agent!.onSubmit("hi", h.bus);
  await flush();
  assert.deepEqual(h.activations, ["claude-code"]);
  assert.deepEqual(h.switches.at(-1), { id: "opus", provider: "", persist: false });
  assert.deepEqual(h.submits, [{ query: "hi", key: ">" }]);
});

test("without presets the arrows fall through to history and the prompt keeps backend info", () => {
  const h = withBackends();
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  assert.equal(agent!.onArrow, undefined);
  assert.equal(agent!.promptInfo?.(), undefined);
});

test("a mode pinned to a preset has no selector and always uses that preset", async () => {
  const h = withBackends({ active: "ash" });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "?": { preset: "claude opus", readOnly: true } },
  }), { presets: PRESETS, call: h.call });
  const ask = modes.find((m) => m.trigger === "?")!;
  assert.equal(ask.onArrow, undefined);
  assert.match(ask.promptInfo!()!, /claude opus/);

  ask.onSubmit("which flag?", h.bus);
  await flush();
  assert.deepEqual(h.activations, ["claude-code"]);
  assert.deepEqual(h.submits, [{ query: "which flag?", key: "?", readOnly: true, jail: { web: true } }]);
});

test("a mode its backend cannot enforce answers on ash instead, never unrestricted; > stays on yours", async () => {
  const h = withBackends({ active: "pi" });
  const infos: string[] = [];
  h.bus.on("ui:info", ({ message }) => infos.push(message));
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "?": { readOnly: true }, "#": { terminalOnly: true }, ",": { systemPrompt: "be terse" } },
  }), { presets: [], call: h.call });
  const mode = (t: string) => modes.find((m) => m.trigger === t)!;
  // The prompt names where the query goes: ash, not pi.
  assert.equal(strip(mode("#").promptInfo!()!), "ash");
  assert.equal(mode(">").promptInfo!(), undefined);
  for (const trigger of ["?", "#", ","]) {
    mode(trigger).onSubmit("q", h.bus);
    await flush();
  }
  assert.deepEqual(h.refusals, []);
  assert.deepEqual(h.activations, ["ash"]);
  assert.deepEqual(h.submits, [
    { query: "q", key: "?", readOnly: true, jail: { web: true } },
    { query: "q", key: "#", terminalOnly: true },
    { query: "q", key: ",", systemPrompt: { text: "be terse", mode: "append" } },
  ]);
  assert.deepEqual(infos, ["→ ash (pi cannot enforce read-only)"]);
  mode(">").onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.activations, ["ash", "pi"]);
});

test("without ash to answer in its place, a mode its backend cannot enforce is refused", async () => {
  const h = withBackends({ active: "pi", caps: { pi: {}, "claude-code": FULL } });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  modes.find((m) => m.trigger === "?")!.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits, []);
  assert.match(h.refusals.at(-1)!, /needs terminal-only, which backend "pi" cannot enforce — not sent/);
  assert.match(h.refusals.at(-1)!, /ash, which could answer it instead, is not available here; choose another backend for this key in \/settings keys/);
});

test("? on pi: the card says ash answers and why; ← ↑↓ steps ash's models, and the pick stays with ash", async () => {
  const h = withBackends({ active: "pi", models: MODEL_LISTS });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const explain = modes.find((m) => m.trigger === "?")!;
  const card = explain.picker!()!.card!(80).map(strip).join("\n");
  assert.match(card, /backend +ash — pi cannot enforce terminal-only/);
  assert.match(card, /terminal explainer, added to the backend's own/);
  const picker = explain.picker!()!;
  picker.cycle(1);
  assert.equal(strip(explain.promptInfo!()!), "ash (mistral/deepseek)");
  explain.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.activations, ["ash"]);
  assert.deepEqual(h.switches.map((s) => s.id), ["deepseek"]);
  assert.deepEqual(h.submits, [{ query: "q", key: "?", terminalOnly: true }]);
});

test("← past the leftmost switch opens /settings keys for the mode's own key, also when an alias opened it", () => {
  const modes = registerAgentModes(captureModes().bus, resolveAgentModes({ "#": "?" }));
  const explain = modes.find((m) => m.trigger === "?")!;
  assert.equal(explain.picker!("?")!.settings!(), "/settings keys ?");
  assert.equal(explain.picker!("#")!.settings!(), "/settings keys ?", "the alias's picks are saved to ? too");
});

test("a terminal-only mode leaves after the answer; > opens again", () => {
  const modes = registerAgentModes(captureModes().bus, resolveAgentModes({}));
  const mode = (trigger: string) => modes.find((m) => m.trigger === trigger)!;
  assert.equal(mode("?").leaveAfterAnswer?.(), true, "the built-in ? answers and hands you back to the shell");
  assert.equal(mode(">").leaveAfterAnswer?.(), false, "> stays open for the next message");
});

test("terminalOnly and system prompts reach agent:submit; a prompt file is re-read on every query", () => {
  const h = withBackends({ active: "ash" });
  const dir = mkdtempSync(join(tmpdir(), "agent-modes-prompt-"));
  const file = join(dir, "man.md");
  writeFileSync(file, "Answer with one command.");
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: {
      "#": { terminalOnly: true },
      "?": { readOnly: true, systemPromptFile: file },
      ",": { systemPrompt: "Only this.", systemPromptMode: "replace" },
    },
  }), { presets: [], call: h.call });
  const mode = (t: string) => modes.find((m) => m.trigger === t)!;
  assert.equal(mode("#").indicator, "○");

  mode("#").onSubmit("why did that fail", h.bus);
  mode("?").onSubmit("list ports", h.bus);
  writeFileSync(file, "Answer with one command and explain each flag.");
  mode("?").onSubmit("list ports", h.bus);
  mode(",").onSubmit("hi", h.bus);

  assert.deepEqual(h.submits, [
    { query: "why did that fail", key: "#", terminalOnly: true },
    { query: "list ports", key: "?", readOnly: true, jail: { web: true }, systemPrompt: { text: "Answer with one command.", mode: "append" } },
    { query: "list ports", key: "?", readOnly: true, jail: { web: true }, systemPrompt: { text: "Answer with one command and explain each flag.", mode: "append" } },
    { query: "hi", key: ",", systemPrompt: { text: "Only this.", mode: "replace" } },
  ]);
});

test("a missing systemPromptFile refuses the query with the reason", () => {
  const h = withBackends();
  const [, ask] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "?": { systemPromptFile: "/nonexistent/agent-sh-prompt.md" } },
  }), { presets: [], call: h.call });
  ask!.onSubmit("q", h.bus);
  assert.deepEqual(h.submits, []);
  assert.match(h.refusals[0]!, /cannot read systemPromptFile/);
});

test("the query waits for an asynchronous model switch (pi) to be confirmed", async () => {
  const h = withBackends({ active: "pi", caps: { pi: {} }, asyncModelSwitch: true });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [{ label: "pi deepseek", backend: "pi", model: "deepseek-chat" }],
    call: h.call,
  });
  agent!.onArrow!(1);
  agent!.onSubmit("hi", h.bus);
  assert.deepEqual(h.submits, [], "not before the backend confirms the model");
  await flush();
  assert.deepEqual(h.submits, [{ query: "hi", key: ">" }]);
});

test("a model switch the backend rejects refuses the query instead of using the old model", async () => {
  const h = withBackends({ active: "ash", rejectModels: ["nope"] });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [{ label: "bad", backend: "ash", provider: "strata", model: "nope" }],
    call: h.call,
  });
  agent!.onArrow!(1);
  agent!.onSubmit("hi", h.bus);
  await flush();
  assert.deepEqual(h.submits, []);
  assert.match(h.refusals.at(-1)!, /could not switch to nope: Unknown model/);
});

// ── Aliases and the home backend ────────────────────────────────────

test("a string value makes a character an alias of that mode", () => {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (msg: string) => { warnings.push(msg); };
  try {
    const modes = resolveAgentModes({
      agentModes: {
        "#": ">", "<": ">", ",": ">", "'": ">",
        "-": { backend: "claude-code" },
        '"': { backend: "ash", readOnly: true },
        "+": "?",        // the built-in explain key
        "=": "#",        // an alias of an alias
        "@": ">>",       // not a trigger at all
      },
    });
    assert.deepEqual(modes.map((m) => m.trigger), [">", "-", '"', "?"]);
    assert.deepEqual(modes[0]!.aliases, ["#", "<", ",", "'"]);
    assert.deepEqual(modes[1]!.aliases, []);
    assert.deepEqual(modes[3]!.aliases, ["+"]);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0]!, /alias "=": "#" is disabled or itself an alias/);
    assert.match(warnings[1]!, /alias "@": ">>" is not a mode/);
  } finally {
    console.warn = warn;
  }

  const h = captureModes();
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({ agentModes: { "#": ">" } }));
  assert.deepEqual(agent!.aliases, ["#"]);
  assert.equal(agent!.id, "agent");
});

test("after a pinned mode answered on another backend, > goes back to the one you chose", async () => {
  const h = withBackends({ active: "pi" });
  const infos: string[] = [];
  h.bus.on("ui:info", ({ message }) => infos.push(message));
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "-": { backend: "claude-code" }, '"': { backend: "ash", model: "deepseek", readOnly: true } },
  }), { presets: [], call: h.call });
  const [agent, claude, readOnly] = modes;

  assert.equal(agent!.promptInfo!(), undefined, "on its own backend > shows the default info");
  claude!.onSubmit("refactor this", h.bus);
  await flush();
  assert.equal(h.active, "claude-code");
  assert.match(agent!.promptInfo!()!, /pi/, "> names the backend it will answer on");

  agent!.onSubmit("and now?", h.bus);
  await flush();
  assert.deepEqual(h.activations, ["claude-code", "pi"]);
  assert.deepEqual(infos, ["→ claude-code", "→ pi"]);

  readOnly!.onSubmit("look only", h.bus);
  await flush();
  agent!.onSubmit("back", h.bus);
  await flush();
  assert.deepEqual(h.activations, ["claude-code", "pi", "ash", "pi"]);
  assert.deepEqual(h.submits.map((e) => e.query), ["refactor this", "and now?", "look only", "back"]);
  assert.equal(h.submits[2]!.readOnly, true);

  // /backend (persisting) moves the home; > then stays there.
  h.bus.emit("config:switch-backend", { name: "ash" });
  agent!.onSubmit("on ash", h.bus);
  await flush();
  assert.deepEqual(h.activations, ["claude-code", "pi", "ash", "pi", "ash"]);
});

test("a mode pinned to a backend/model shows that target, not the active backend", () => {
  const h = withBackends({ active: "pi" });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { '"': { backend: "ash", provider: "mistral", model: "deepseek-v4" }, "-": { backend: "claude-code" } },
  }), { presets: [], call: h.call });
  assert.match(modes[1]!.promptInfo!()!, /ash \(mistral\/deepseek-v4\)/);
  assert.match(modes[2]!.promptInfo!()!, /claude-code/);
  assert.doesNotMatch(modes[2]!.promptInfo!()!, /\(/, "no model known for claude-code yet");
  h.bus.emit("agent:info", { name: "claude-code", version: "t", model: "opus" });
  assert.match(modes[2]!.promptInfo!()!, /claude-code \(opus\)/);
});

const MODEL_LISTS = {
  pi: [{ id: "deepseek", provider: "mistral" }, { id: "large", provider: "mistral" }, { id: "qwen", provider: "strata" }],
  "claude-code": [{ id: "opus", provider: "claude-code" }, { id: "sonnet", provider: "claude-code" }],
  ash: [{ id: "deepseek", provider: "mistral" }, { id: "qwen", provider: "strata" }],
};

test("the prompt picker steps through the home backend's models; the pick answers > until /model", async () => {
  const h = withBackends({ active: "pi", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  h.bus.emit("agent:info", { name: "pi", version: "t", model: "deepseek", provider: "mistral" });

  const picker = agent!.picker!()!;
  assert.ok(picker, "pi lists models, so > has a picker");
  assert.equal(picker.cycle(1), true);
  assert.match(agent!.promptInfo!()!, /pi \(mistral\/large\)/, "the prompt names the pick");
  agent!.onSubmit("q1", h.bus);
  await flush();
  assert.deepEqual(h.switches.at(-1), { id: "large", provider: "mistral", persist: false });
  assert.deepEqual(h.submits.map((e) => e.query), ["q1"]);

  const again = agent!.picker!()!;
  again.cycle(1);
  assert.match(agent!.promptInfo!()!, /pi \(strata\/qwen\)/, "starts from the current pick");
  again.cancel();
  assert.match(agent!.promptInfo!()!, /pi \(mistral\/large\)/, "cancel restores the pick from before");
  const third = agent!.picker!()!;
  third.cycle(-1);
  third.cycle(-1);
  assert.match(agent!.promptInfo!()!, /pi \(strata\/qwen\)/, "↑ wraps around");

  h.bus.emit("config:switch-model", { id: "deepseek", provider: "mistral" });
  assert.equal(agent!.promptInfo!(), undefined, "a /model by hand replaces the pick");
});

test("a pinned mode picks among its own backend's models, also before that backend ran", async () => {
  const h = withBackends({ active: "pi", models: MODEL_LISTS });
  const [, claude, readOnly] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: {
      "-": { backend: "claude-code" },
      '"': { backend: "ash", provider: "mistral", model: "deepseek", readOnly: true },
    },
  }), { presets: [], call: h.call });

  const cp = claude!.picker!()!;
  cp.cycle(1);                       // no claude-code model known yet: the first
  assert.match(claude!.promptInfo!()!, /claude-code \(opus\)/);
  cp.cycle(1);
  claude!.onSubmit("q", h.bus);
  await flush();
  assert.equal(h.active, "claude-code");
  assert.deepEqual(h.switches.at(-1), { id: "sonnet", provider: "claude-code", persist: false });

  const rp = readOnly!.picker!()!;
  rp.cycle(1);                       // from the pinned deepseek to the next
  assert.match(readOnly!.promptInfo!()!, /ash \(strata\/qwen\)/);
  readOnly!.onSubmit("look", h.bus);
  await flush();
  assert.deepEqual(h.switches.at(-1), { id: "qwen", provider: "strata", persist: false });
  assert.equal(h.submits.at(-1)!.readOnly, true, "the pick keeps the mode's restrictions");
});

test("the active backend's live list wins; a backend that lists nothing has no model to step", () => {
  const h = withBackends({ active: "pi", models: { pi: MODEL_LISTS.pi } });
  h.bus.onPipe("config:get-models", (payload) => ({
    ...payload,
    models: [{ id: "fresh", provider: "mistral" } as never],
  }));
  const [agent, readOnly] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { '"': { backend: "ash", readOnly: true } },
  }), { presets: [], call: h.call });
  agent!.picker!()!.cycle(1);
  assert.match(agent!.promptInfo!()!, /pi \(mistral\/fresh\)/);
  const rp = readOnly!.picker!()!;
  assert.equal(rp.cycle(1), false, "ash lists no models here: the model segment does not move");
  assert.ok(rp.segments!().length > 0, "the h and rw segments are still there");
});

// ── ← segments: rw, h and the card ────────────────────────────────

const segmentTexts = (picker: ModePicker): string[] =>
  picker.segments!().map((s) => (s.focused ? `[${s.text}]` : s.text) + (s.muted ? "!" : ""));

test("← segments: h rw left of the model; ← and → move the focus, ← past h ends", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw"], "the model is focused first");
  assert.equal(picker.focus!(1), false, "→ on the model leaves the picker");
  assert.equal(picker.focus!(-1), true);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[rw]"]);
  picker.focus!(-1);
  picker.focus!(-1);
  assert.deepEqual(segmentTexts(picker), ["[h:on]", "rw"]);
  assert.equal(picker.focus!(-1), false, "h is the leftmost");
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["[h:off]", "rw"], "↑/↓ changes the focused switch in place");
});

test("rw ⇄ r switches read-only for the session; the indicator follows; Esc restores", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  assert.equal(agent!.indicator, "●");

  const picker = agent!.picker!()!;
  picker.focus!(-1);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[r]"]);
  assert.equal(agent!.indicator, "○");
  agent!.onSubmit("look", h.bus);
  await flush();
  assert.equal(h.submits.at(-1)!.readOnly, true);

  const again = agent!.picker!()!;
  again.focus!(-1);
  again.cycle(-1);
  again.cancel();
  assert.equal(agent!.indicator, "○", "Esc keeps read-only from before ←");
});

test("the access switch goes rw → r → j (jailed) → t → rw; ◐ marks the jail; the query asks for one", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS, caps: { ash: { ...FULL, jail: true } } });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  picker.focus!(-1);
  picker.cycle(1);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[j]", "w:on"], "with j, the jail's web shows right of it");
  assert.equal(agent!.indicator, "◐");
  assert.match(picker.card!(80).map(strip).join("\n"), /access\s+jailed — files change only in this project/);
  assert.match(picker.card!(80).map(strip).join("\n"), /web\s+on — the internet; nothing on this machine is reachable/);
  agent!.onSubmit("fix the build", h.bus);
  await flush();
  assert.deepEqual(h.submits.at(-1)!.jail, { web: true });
  assert.equal(h.submits.at(-1)!.readOnly, undefined);

  const again = agent!.picker!()!;
  again.focus!(-2);
  again.cycle(1);
  assert.deepEqual(segmentTexts(again), ["h:on", "[t]"], "j wraps to t, and w goes");
  again.cycle(1);
  assert.deepEqual(segmentTexts(again), ["h:on", "[rw]"], "t wraps to rw");
  again.cycle(-1);
  assert.deepEqual(segmentTexts(again), ["h:on", "[t]"], "↑ from rw goes to t");
  again.cycle(-1);
  assert.deepEqual(segmentTexts(again), ["h:on", "[j]", "w:on"], "and back on to j");
});

test("? starts as t and can become a read-write agent; the query, the indicator and the card follow", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const explain = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call })
    .find((m) => m.trigger === "?")!;
  const picker = explain.picker!()!;
  picker.focus!(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[t]"], "the built-in ? opens terminal-only");
  assert.equal(explain.leaveAfterAnswer!(), true);
  assert.match(picker.card!(80).map(strip).join("\n"), /access\s+terminal only: no tools/);

  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[rw]"], "↓ from t goes to rw");
  assert.equal(explain.leaveAfterAnswer!(), false);
  assert.equal(explain.indicator, "●");
  assert.match(picker.card!(80).map(strip).join("\n"), /access\s+read-write/);
  explain.onSubmit("do the work", h.bus);
  await flush();
  assert.deepEqual(h.submits.at(-1), { query: "do the work", key: "?" }, "no terminalOnly in the payload");
  assert.equal(h.helped.at(-1), "do the work", "the helper's instructions, not the explainer's");
  assert.equal(h.explained.length, 0);

  picker.cycle(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[t]"], "↑ from rw goes back to t");
  assert.equal(explain.leaveAfterAnswer!(), true);
  assert.equal(explain.indicator, "○");
  explain.onSubmit("what does this mean", h.bus);
  await flush();
  assert.deepEqual(h.submits.at(-1), { query: "what does this mean", key: "?", terminalOnly: true });
  assert.equal(explain.leaveAfterAnswer!(), true);
  assert.equal(h.explained.at(-1), "what does this mean");
});

test("> stepped to t answers as the explainer and hands the shell back; Esc restores rw", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  picker.focus!(-1);
  picker.cycle(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[t]"], "↑ from rw goes to t");
  assert.equal(agent!.leaveAfterAnswer!(), true);

  picker.cancel();
  assert.deepEqual(segmentTexts(agent!.picker!()!), ["h:on", "rw"], "Esc restores rw");
  assert.equal(agent!.leaveAfterAnswer!(), false);

  const again = agent!.picker!()!;
  again.focus!(-1);
  again.cycle(-1);
  assert.deepEqual(segmentTexts(again), ["h:on", "[t]"]);
  agent!.onSubmit("what does this error mean", h.bus);
  await flush();
  assert.deepEqual(h.submits.at(-1), { query: "what does this error mean", key: ">", terminalOnly: true });
  assert.equal(agent!.leaveAfterAnswer!(), true);
  assert.deepEqual(h.explained, ["what does this error mean"]);
});

test("switching t on or off starts a new conversation once; no switch, no reset", async () => {
  const h = withBackends({ active: "ash" });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  agent!.onSubmit("one", h.bus);
  await flush();
  agent!.onSubmit("two", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "submit"], "the same access level keeps the conversation");

  const picker = agent!.picker!()!;
  picker.focus!(-1);
  picker.cycle(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[t]"]);
  agent!.onSubmit("three", h.bus);
  await flush();

  const back = agent!.picker!()!;
  back.focus!(-1);
  back.cycle(1);
  assert.deepEqual(segmentTexts(back), ["h:on", "[rw]"], "t wraps to rw");
  agent!.onSubmit("four", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "submit", "reset", "submit", "reset", "submit"],
    "t and rw are different conversations: one reset before each query that switches");
});

test("w turns the jail's web off and on for the session; the card says what each means", async () => {
  const h = withBackends({
    active: "ash", models: MODEL_LISTS, caps: { ash: { ...FULL, jail: true } },
    jailStatus: { available: true, web: "host" },
  });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({
    jail: { rw: ["~/.cache/shared"], nix: true },
    agentModes: { ">": { jail: { ro: ["/srv/docs"] } } },
  }), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  picker.focus!(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "j", "[w:on]"]);
  const card = picker.card!(80).map(strip).join("\n");
  assert.match(card, /web\s+on — shares this machine's network \(pasta is not installed\)/);
  assert.match(card, /writable\s+the project, ~\/\.cache\/shared \(missing, left out\)/);
  assert.match(card, /readable\s+\/srv\/docs/);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "j", "[w:off]"]);
  assert.match(picker.card!(80).map(strip).join("\n"), /web\s+off — loopback only \(nix still downloads through its daemon\)/);
  assert.doesNotMatch(picker.card!(80).map(strip).join("\n"), /\bapi\b/, "ash asks its API from outside the jail");
  agent!.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits.at(-1)!.jail, { rw: ["~/.cache/shared"], nix: true, ro: ["/srv/docs"], web: false });

  const again = agent!.picker!()!;
  again.focus!(-1);
  assert.deepEqual(segmentTexts(again), ["h:on", "j", "[w:off]"], "it holds for the session");
  again.cycle(1);
  again.cancel();
  assert.deepEqual(segmentTexts(agent!.picker!()!), ["h:on", "j", "w:off"], "Esc undoes it");
});

test("a backend that runs whole in the jail: with web off the card says it still reaches its API", () => {
  const h = withBackends({
    active: "claude-code", models: MODEL_LISTS, caps: { "claude-code": { ...FULL, jail: true } },
    jailStatus: { available: true, web: "pasta" },
  });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({ agentModes: { ">": { jail: { web: false } } } }), { presets: [], call: h.call });
  const card = agent!.picker!()!.card!(80).map(strip).join("\n");
  assert.match(card, /access\s+jailed — files change only in this project/);
  assert.match(card, /api\s+claude-code still reaches its own API, through a proxy/);
});

test("a jail on a backend that cannot hold one is marked and the query refused", async () => {
  const h = withBackends({ active: "claude-code", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({ agentModes: { ">": { jail: true } } }), { presets: [], call: h.call });
  assert.equal(agent!.indicator, "◐");
  const picker = agent!.picker!()!;
  picker.focus!(-2);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[j]!", "w:on"]);
  picker.cancel();
  agent!.onSubmit("q", h.bus);
  await flush();
  assert.equal(h.submits.length, 0);
  assert.match(h.refusals.at(-1)!, /needs a jail/);
});

test("jail in settings: ◐ by default; readOnly and terminalOnly win over it", () => {
  const [jailed, both, terminal] = resolveAgentModes({
    agentModes: { ">": { jail: true }, "?": { jail: true, readOnly: true }, "#": { jail: true, terminalOnly: true } },
  });
  assert.equal(jailed!.jail, true);
  assert.equal(jailed!.indicator, "◐");
  assert.equal(both!.jail, false);
  assert.equal(both!.indicator, "○");
  assert.equal(terminal!.jail, false);
});

test("read-only picked on a backend that cannot enforce it answers on ash; rw goes back to that backend", async () => {
  const h = withBackends({ active: "pi", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  picker.focus!(-1);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[r]"]);
  assert.equal(strip(agent!.promptInfo!()!), "ash");
  agent!.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.refusals, []);
  assert.deepEqual(h.submits, [{ query: "q", key: ">", readOnly: true, jail: { web: true } }]);
  picker.cycle(-1);
  assert.equal(strip(agent!.promptInfo!()!), "pi");
});

test("read-only on a backend that holds it with a jail (pi): it answers, given the key's jail options", async () => {
  const h = withBackends({ active: "pi", models: MODEL_LISTS, caps: { ash: FULL, pi: { readOnly: true, jail: true } } });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({
    jail: { egress: ["llm.corp.example"] },
    agentModes: { ">": { jail: { web: false } } },
  }), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  picker.focus!(-1);
  picker.focus!(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[j]", "w:off"]);
  picker.cycle(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[r]"]);
  assert.equal(agent!.promptInfo!(), undefined, "pi itself answers: no ash in its place");
  agent!.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.refusals, []);
  assert.deepEqual(h.submits, [{ query: "q", key: ">", readOnly: true, jail: { egress: ["llm.corp.example"], web: false } }]);
});

test("h:off: a folder agent — no shell history, and a new conversation each time h turns over", async () => {
  const h = withBackends({ active: "ash" });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { ">": { history: false } },
  }), { presets: [], call: h.call });

  const picker = agent!.picker!()!;
  assert.deepEqual(segmentTexts(picker), ["h:off", "rw"]);
  agent!.onSubmit("one", h.bus);
  agent!.onSubmit("two", h.bus);
  assert.deepEqual(h.history, ["skip", "submit", "skip", "submit"]);
  assert.deepEqual(h.submits.map((submit) => submit.history), [false, false]);

  picker.focus!(-1);
  picker.focus!(-1);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["[h:on]", "rw"]);
  agent!.onSubmit("three", h.bus);
  assert.deepEqual(h.history.slice(4), ["reset", "submit"], "history back on: fresh conversation, with history");
});

test("share false stays out of the submit's defaults and is shown on the mode card", async () => {
  const h = withBackends({ active: "ash" });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "#": { share: false } },
  }), { presets: [], call: h.call });
  const local = modes.find((mode) => mode.trigger === "#")!;
  const plain = modes.find((mode) => mode.trigger === ">")!;
  assert.match(local.picker!()!.card!(80).map(strip).join("\n"), /shares\s+no/);
  assert.match(plain.picker!()!.card!(80).map(strip).join("\n"), /shares\s+yes/);

  local.onSubmit("local only", h.bus);
  await flush();
  assert.equal(h.submits[0]!.share, false);
  plain.onSubmit("shared", h.bus);
  await flush();
  assert.equal(h.submits[1]!.share, undefined, "the default keeps the old submit shape");
});

// ── a folder change starts a new conversation ──────────────────────

test("the same folder keeps the conversation going, query after query", async () => {
  const h = withBackends({ active: "ash", cwd: "/work/app" });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });

  agent!.onSubmit("one", h.bus);
  await flush();
  agent!.onSubmit("two", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "submit"], "the agent still knows the folder");
  assert.deepEqual(h.submits.map((s) => s.query), ["one", "two"]);
});

test("another folder starts a new conversation before the query, and says which", async () => {
  const h = withBackends({ active: "ash", cwd: join(homedir(), "work", "app") });
  const infos: string[] = [];
  h.bus.on("ui:info", ({ message }) => infos.push(message));
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });

  agent!.onSubmit("one", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit"], "the first query to a backend never resets");

  h.cwd = join(homedir(), "work", "other");
  agent!.onSubmit("two", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "reset", "submit"], "exactly one reset, before the second submit");
  assert.deepEqual(infos, ["(new conversation in ~/work/other)"], "the home directory reads as ~");

  agent!.onSubmit("three", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "reset", "submit", "submit"], "that folder stays");
});

test("each backend remembers its own folder: ash in /a, claude-code in /b, ash in /b resets ash", async () => {
  const h = withBackends({ active: "ash", cwd: "/a" });
  const infos: string[] = [];
  h.bus.on("ui:info", ({ message }) => infos.push(message));
  const [agent, claude] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "-": { backend: "claude-code" } },
  }), { presets: [], call: h.call });

  agent!.onSubmit("ash, in /a", h.bus);
  await flush();
  h.cwd = "/b";
  claude!.onSubmit("claude-code, in /b", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "submit"], "claude-code's first query resets nothing");

  agent!.onSubmit("ash again, in /b", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "submit", "reset", "submit"], "ash's conversation was about /a");
  assert.equal(infos.at(-1), "(new conversation in /b)");
});

test("a switch and a folder change in the same query: one reset, and the folder is still named", async () => {
  const h = withBackends({ active: "ash", cwd: "/a" });
  const infos: string[] = [];
  h.bus.on("ui:info", ({ message }) => infos.push(message));
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });

  agent!.onSubmit("one", h.bus);
  await flush();

  const picker = agent!.picker!()!;
  picker.focus!(-1);
  picker.focus!(-1);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["[h:off]", "rw"]);

  h.cwd = "/b";
  agent!.onSubmit("two", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "reset", "skip", "submit"], "one reset for both reasons");
  assert.deepEqual(infos, ["(new conversation in /b)"], "and the info line for the folder change");
});

test("/new resets the backend a mode asks: at once when it is the active one, else with its next query", async () => {
  const h = withBackends({ active: "ash" });
  const [agent, claude] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "-": { label: "claude", backend: "claude-code" }, "?": false },
  }), { presets: [], call: h.call });

  agent!.onSubmit("one", h.bus);
  await flush();
  agent!.newConversation!();
  assert.deepEqual(h.history, ["submit", "reset"]);

  // claude-code does not hear a reset now: nothing is said to ash instead.
  claude!.newConversation!();
  assert.deepEqual(h.history, ["submit", "reset"]);
  agent!.onSubmit("two", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "reset", "submit"], "ash keeps its conversation");

  claude!.onSubmit("three", h.bus);
  await flush();
  assert.equal(h.active, "claude-code");
  assert.deepEqual(h.history.slice(3), ["reset", "submit"]);
  claude!.onSubmit("four", h.bus);
  await flush();
  assert.deepEqual(h.history.slice(5), ["submit"], "once");
});

test("no registry: nothing knows the folder, so no reset and no crash", async () => {
  const h = captureModes();
  const resets: string[] = [];
  h.bus.on("agent:reset-session", () => resets.push("reset"));
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}));

  agent!.onSubmit("one", h.bus);
  agent!.onSubmit("two", h.bus);
  assert.deepEqual(h.submits.map((s) => s.query), ["one", "two"], "both went out as before");
  assert.deepEqual(resets, []);
});

test("Enter's card names backend, model, access, history and instructions", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const [, helper] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: {
      "?": { label: "helper", readOnly: true, systemPrompt: "You are a terminal helper.\nOne command at a time." },
    },
  }), { presets: [], call: h.call });
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "qwen", provider: "strata" });
  const card = helper!.picker!()!.card!(100).map(strip);
  const text = card.join("\n");
  assert.ok(card.every((line) => line.length <= 80), "at most 80 columns");
  assert.match(card[0]!, /helper \?/);
  assert.match(text, /backend\s+ash/);
  assert.match(text, /model\s+strata\/qwen/);
  assert.match(text, /access\s+read-only/);
  assert.match(text, /history\s+on/);
  assert.match(text, /You are a terminal helper\./);
  assert.match(text, /One command at a time\./);
});

test("modelLabels rename models in the prompt; claude-code ids stay bare", () => {
  const h = withBackends({ active: "pi", models: MODEL_LISTS });
  const labels: Record<string, string> = { "strata/qwen": "Qwen local", opus: "Opus" };
  const [agent, claude] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "-": { backend: "claude-code" } },
  }), { presets: [], call: h.call, modelLabels: () => labels });

  const picker = agent!.picker!()!;
  picker.cycle(-1);                                  // wraps to the last: strata/qwen
  assert.match(agent!.promptInfo!()!, /pi \(Qwen local\)/, "labelled by provider/id");
  picker.cycle(-1);
  assert.match(agent!.promptInfo!()!, /pi \(mistral\/large\)/, "no label: provider/id");

  claude!.picker!()!.cycle(1);
  assert.match(claude!.promptInfo!()!, /claude-code \(Opus\)/, "labelled by the bare id");
  labels.opus = "  ";
  assert.match(claude!.promptInfo!()!, /claude-code \(opus\)/, "a blank label is ignored");
});

test("only the safe keys can open a mode; paths, shell syntax and non-ASCII keys are refused", async () => {
  const { SAFE_TRIGGERS } = await import("../../src/shell/agent-modes.js");
  assert.deepEqual([...SAFE_TRIGGERS], [">", "<", "#", "-", "+", ",", "'", '"', "?", "=", "@"]);
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (msg: string) => { warnings.push(msg); };
  try {
    const refused = [".", "~", "/", "!", "$", "%", "^", "`", "\\", "(", "[", "{", "*", ":", "_", ";", "&", "|",
      "a", "1", " ", "ö", "§", "»"];
    const modes = resolveAgentModes({
      agentModes: Object.fromEntries([...refused.map((k) => [k, ">"]), ["@", { readOnly: true }]]),
    });
    assert.deepEqual(modes.map((m) => m.trigger), [">", "@", "?"]);
    assert.deepEqual(modes[0]!.aliases, []);
    assert.equal(warnings.length, refused.length);
    // (Integer-like keys such as "1" come first in a JS object, so look it up.)
    assert.match(warnings.find((w) => w.includes('"."'))!, /ignoring trigger "\." \(not a safe key; use one of > < # - \+ , ' " \? = @\)/);
  } finally {
    console.warn = warn;
  }
});

test("history on: the terminal helper prompt goes along where the backend takes one; off: none", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const [agent, folder, own] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "-": { history: false }, "?": { systemPrompt: "Mine." } },
  }), { presets: [], call: h.call });
  agent!.onSubmit("helper", h.bus);
  folder!.onSubmit("folder", h.bus);
  own!.onSubmit("own", h.bus);
  await flush();
  assert.deepEqual(h.helped, ["helper"], "only the history mode without its own prompt");
  assert.deepEqual(h.submits.find((s) => s.query === "own"), {
    query: "own", key: "?", systemPrompt: { text: "Mine.", mode: "append" },
  });

  const card = agent!.picker!()!.card!(80).map(strip).join("\n");
  assert.match(card, /terminal helper, added to the backend's own/);
  const folderCard = folder!.picker!()!.card!(80).map(strip).join("\n");
  assert.match(folderCard, /the backend's own \(CLAUDE\.md/);
});

test("the terminal helper is left out, not refused, on a backend without system prompts", async () => {
  const h = withBackends({ active: "pi", caps: { pi: {} }, models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  agent!.onSubmit("plain", h.bus);
  await flush();
  assert.deepEqual(h.submits, [{ query: "plain", key: ">" }]);
  assert.deepEqual(h.helped, []);
  assert.deepEqual(h.refusals, []);
});

test("followUp: interactive in settings no longer opens the mode by itself after a command", async () => {
  const h = withBackends({ active: "ash" });
  const runs: Array<{ id: string; query: string }> = [];
  h.bus.on("input-mode:run", (e) => runs.push(e));
  const [direct, learn] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "?": { followUp: "interactive" } },
  }), { presets: [], call: h.call });
  assert.ok(direct!.shellEscape && learn!.shellEscape, "agent modes take !command");

  const ranStaged = async (mode: InputModeConfig, command: string) => {
    mode.onSubmit("what next?", h.bus);
    // What the removed follow-up watched: a command staged by the mode's
    // agent, then typed as !command, its end, and the prompt drawn again.
    h.bus.emit("shell:queue-command", { command });
    h.bus.emit("agent:processing-done", {} as never);
    h.bus.emit("input-mode:shell-command", { id: mode.id, command });
    h.bus.emit("shell:command-done", { command, output: "", outputRaw: "", cwd: "/", exitCode: 0 });
    h.bus.emit("shell:prompt-ready", {});
    await flush();
  };
  await ranStaged(learn!, "df -h");
  await ranStaged(direct!, "du -sh .");
  assert.deepEqual(runs, [], "a finished command leaves you at the shell, whatever the settings say");
});

test("every safe key has a colour of its own; > takes the palette's accent (cyan), and no other key is cyan", () => {
  const colours = SAFE_TRIGGERS.map((key) => triggerColour(key));
  assert.equal(new Set(colours).size, SAFE_TRIGGERS.length, "no two keys share a colour");
  assert.equal(triggerColour(">"), p.accent);
  for (const key of SAFE_TRIGGERS.filter((k) => k !== ">")) assert.notEqual(triggerColour(key), "\x1b[36m", `${key} is not cyan too`);
  for (const colour of colours) assert.match(colour, /^\x1b\[\d+m$/, `basic SGR, so it follows the terminal theme: ${JSON.stringify(colour)}`);
  assert.equal(triggerColour("?"), triggerColour("?"), "stable");
  assert.equal(triggerColour("x"), p.accent, "an unknown key falls back to >");
});

test("the card and the icon name the mode by the key it was opened with: an alias shows its own sign", () => {
  const h = withBackends({ active: "ash" });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "#": ">", "?": { label: "man", readOnly: true } },
  }), { presets: [], call: h.call });
  assert.deepEqual(agent!.aliases, ["#"]);

  const own = agent!.picker!()!.card!(100)[0]!;
  assert.match(own, /agent \x1b\[36m\x1b\[1m❯\x1b\[0m/, "opened by its trigger: its icon, in >'s cyan");
  const alias = agent!.picker!("#")!.card!(100)[0]!;
  assert.match(alias, /agent \x1b\[35m\x1b\[1m#\x1b\[0m/, "opened by #: the #, in #'s magenta");
  assert.ok(strip(alias).includes("agent # ") && !strip(alias).includes("❯"));

  assert.equal(modePromptIcon(agent!, ">"), "❯");
  assert.equal(modePromptIcon(agent!, "#"), "#");
  assert.equal(styledIcon("#", "#"), "\x1b[35m\x1b[1m#\x1b[0m");
});

test("mountAgentModes: reload() registers what the settings say now, takes the old modes and listeners back, keeps what was learnt", async () => {
  const h = withBackends({ active: "pi", models: MODEL_LISTS });
  const unregistered: string[] = [];
  h.bus.on("input-mode:unregister", ({ id }) => unregistered.push(id));
  /** Listeners on an event, to see that a reload does not leave the old ones behind. */
  const count = (event: string): number =>
    ((h.bus as unknown as { listeners: Map<string, unknown[]> }).listeners.get(event) ?? []).length;
  let settings: Parameters<typeof resolveAgentModes>[0] = { agentModes: { "-": { backend: "claude-code" } } };
  const mounted = mountAgentModes(h.bus, () => settings, { call: h.call });
  assert.deepEqual(mounted.modes().map((m) => m.trigger), [">", "-", "?"]);
  const listening = ["agent:info", "config:switch-backend", "config:switch-model", "shell:command-done"].map(count);
  h.bus.emit("agent:info", { name: "claude-code", version: "t", model: "opus" });
  assert.equal(mounted.homeBackend(), "pi");

  settings = { agentModes: { "-": false, "@": { label: "ro", readOnly: true } } };
  mounted.reload();
  assert.deepEqual(unregistered, ["agent", "agent-compare", "agent-2d", "agent-3f"]);
  assert.deepEqual(mounted.modes().map((m) => m.trigger), [">", "@", "?"]);

  // What the modes learnt before the reload is still known: claude-code's model.
  settings = { agentModes: { "-": { backend: "claude-code" } } };
  mounted.reload();
  // The same settings as at first: as many listeners as then.
  assert.deepEqual(["agent:info", "config:switch-backend", "config:switch-model", "shell:command-done"].map(count), listening);
  const claude = h.modes.at(-2)!;
  assert.equal(claude.trigger, "-");
  assert.equal(strip(claude.promptInfo!()!), "claude-code (opus)");
  assert.equal(mounted.homeBackend(), "pi");
});

test("mountAgentModes: a reload keeps the backend's folder, so a query from another folder still starts a new conversation", async () => {
  const h = withBackends({ active: "ash", cwd: "/a" });
  const infos: string[] = [];
  h.bus.on("ui:info", ({ message }) => infos.push(message));
  // Only >: the mode registered last is the one the reload put in place.
  const mounted = mountAgentModes(h.bus, () => ({ agentModes: { "?": false, ">>": false } }), { call: h.call });

  h.modes.at(-1)!.onSubmit("one, in /a", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit"], "the first query starts the conversation");

  mounted.reload();
  h.cwd = "/b";
  h.modes.at(-1)!.onSubmit("two, in /b", h.bus);
  await flush();
  assert.deepEqual(h.history, ["submit", "reset", "submit"], "ash's conversation was about /a, before the reload too");
  assert.deepEqual(infos, ["(new conversation in /b)"]);
});

test("typing in the model picker narrows ↑/↓ to the matching models and picks the first match", () => {
  const models = {
    ...MODEL_LISTS,
    pi: [
      { id: "deepseek-v4", provider: "mistral" }, { id: "large", provider: "mistral" },
      { id: "qwen", provider: "strata" }, { id: "deepseek-v4", provider: "openrouter" },
    ],
  };
  const h = withBackends({ active: "pi", models });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  h.bus.emit("agent:info", { name: "pi", version: "t", model: "large", provider: "mistral" });

  const picker = agent!.picker!()!;
  assert.equal(picker.search!("DEEPS"), true, "any case");
  assert.match(agent!.promptInfo!()!, /pi \(mistral\/deepseek-v4\)/, "the first match is picked");
  const choices = picker.choices!();
  assert.deepEqual(choices.map((c) => [c.name, c.selected]), [["mistral/deepseek-v4", true], ["openrouter/deepseek-v4", false]]);
  assert.deepEqual(choices[0]!.match, [8, 13], "where the name matched");
  picker.cycle(1);
  assert.match(agent!.promptInfo!()!, /pi \(openrouter\/deepseek-v4\)/, "↓ steps through the matches only");
  picker.cycle(1);
  assert.match(agent!.promptInfo!()!, /pi \(mistral\/deepseek-v4\)/, "and wraps around them");

  picker.search!("strata");
  assert.match(agent!.promptInfo!()!, /pi \(strata\/qwen\)/, "the provider matches too");
  picker.search!("");
  assert.equal(picker.choices!().length, 4, "an empty search lists all again");

  picker.focus!(-1);
  assert.equal(picker.search!("x"), false, "a switch other than the model is not searched");
  picker.cancel();
  assert.equal(agent!.promptInfo!(), undefined, "cancel restores the model from before");
});

// ── ← thinking: the level right of the model ───────────────────────

const THINKING = { level: "medium", levels: ["off", "low", "medium", "high"], supported: true };

test("← focuses the thinking level first, drawn right of the model; ↑/↓ steps it, ← goes on to the model", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS, thinking: THINKING });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  const segments = picker.segments!();
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[think:medium]"], "the backend's own level, focused");
  assert.equal(segments.at(-1)!.after, true, "drawn right of the model");
  assert.ok(segments.slice(0, -1).every((s) => !s.after), "h and rw stay left of it");
  assert.equal(picker.focus!(1), false, "→ on the thinking level closes the picker");

  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[think:high]"]);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[think:off]"], "high wraps to off");
  picker.cycle(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[think:high]"], "↑ goes back");

  assert.equal(picker.focus!(-1), true);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "think:high"], "← from think focuses the model");
  picker.focus!(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "[rw]", "think:high"]);
  picker.focus!(-1);
  assert.equal(picker.focus!(-1), false, "h is the leftmost");
});

test("a key's own thinking level is shown as is, and ↑/↓ steps from it", () => {
  const h = withBackends({ active: "ash", thinking: THINKING });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({ agentModes: { ">": { thinking: "low" } } }), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[think:low]"]);
  picker.cycle(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[think:off]"], "↑ from low goes to off");
  picker.commit!();
  assert.deepEqual(h.saves, [{ key: ">", thinking: "off" }]);
});

test("Esc puts the thinking level back; Enter saves the one kept", () => {
  const h = withBackends({ active: "ash", thinking: THINKING });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  picker.cycle(1);                          // the backend's medium → high
  picker.cancel();
  assert.deepEqual(segmentTexts(agent!.picker!()!), ["h:on", "rw", "[think:medium]"], "the backend's level again");
  assert.deepEqual(h.saves, [], "Esc writes nothing");

  const kept = agent!.picker!()!;
  kept.cycle(1);
  kept.cycle(1);                            // high → off
  kept.cycle(-1);                           // off → high
  kept.commit!();
  assert.deepEqual(h.saves, [{ key: ">", thinking: "high" }]);
});

test("on pi a query with a thinking level picked sends it for the session, before agent:submit", async () => {
  // pi has no per-run level, so its session gets the set-thinking.
  const h = withBackends({ active: "pi", thinking: THINKING });
  const order: string[] = [];
  h.bus.on("config:set-thinking", ({ level }) => order.push(`thinking ${level}`));
  h.bus.on("agent:submit", () => order.push("submit"));
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  agent!.picker!()!.cycle(1);                // medium → high
  agent!.onSubmit("why so quiet", h.bus);
  await flush();
  assert.deepEqual(h.thinkings, [{ level: "high", persist: false }], "not saved as your preference");
  assert.deepEqual(order, ["thinking high", "submit"], "set before the query goes");
  assert.equal(h.submits[0]!.thinking, undefined, "pi takes no level on the submit itself");
});

test("on ash a key's thinking level rides in agent:submit, and no config:set-thinking is sent", async () => {
  const h = withBackends({ active: "ash", thinking: THINKING });
  const [agent] = registerAgentModes(h.bus,
    resolveAgentModes({ agentModes: { ">": { thinking: "high" } } }), { presets: [], call: h.call });
  agent!.onSubmit("dig in", h.bus);
  await flush();
  assert.deepEqual(h.thinkings, [], "the run's own level, not the session's");
  assert.equal(h.submits[0]!.thinking, "high");
  assert.equal(h.submits[0]!.query, "dig in");

  const plain = withBackends({ active: "ash", thinking: THINKING });
  const [none] = registerAgentModes(plain.bus, resolveAgentModes({}), { presets: [], call: plain.call });
  none!.onSubmit("no level", plain.bus);
  await flush();
  assert.equal(plain.submits[0]!.thinking, undefined, "a key without a level sends none");
});

test("no thinking levels: no think segment, the model focused first, and no level set", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw"], "the model is focused first, as before");
  assert.equal(picker.focus!(1), false, "→ on the model still closes the picker");
  agent!.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.thinkings, []);

  const off = withBackends({ active: "ash", thinking: { level: "off", levels: ["off"], supported: false } });
  const [none] = registerAgentModes(off.bus, resolveAgentModes({}), { presets: [], call: off.call });
  assert.deepEqual(segmentTexts(none!.picker!()!), ["h:on", "rw"], "supported: false means none either");
});

test("the level shows only while the mode's queries go to the active backend", () => {
  const h = withBackends({ active: "ash", thinking: THINKING });
  const [agent, pinned] = registerAgentModes(h.bus,
    resolveAgentModes({ agentModes: { "-": { backend: "claude-code" } } }), { presets: [], call: h.call });
  assert.ok(segmentTexts(agent!.picker!()!).some((text) => text.includes("think:")), "> asks the active backend");
  assert.equal(segmentTexts(pinned!.picker!()!).some((text) => text.includes("think:")), false,
    "claude-code answers this key: ash's level does not apply");
});

test("an inactive backend's registered thinking shows before its first query, and each key sends its own level", async () => {
  const h = withBackends({
    active: "ash",
    thinking: THINKING,
    backendThinking: {
      "claude-code": { level: "default", levels: ["default", "low", "high"], supported: true, perQuery: true },
    },
  });
  const modes = registerAgentModes(h.bus, resolveAgentModes({ agentModes: {
    "-": { backend: "claude-code", thinking: "low" },
    "+": { backend: "claude-code", thinking: "high" },
  } }), { presets: [], call: h.call });
  const minus = modes.find((mode) => mode.trigger === "-")!;
  const plus = modes.find((mode) => mode.trigger === "+")!;
  assert.ok(segmentTexts(minus.picker!()!).some((text) => text.includes("think:low")));
  assert.ok(segmentTexts(plus.picker!()!).some((text) => text.includes("think:high")),
    "claude-code's registration answers while ash is still active");

  minus.onSubmit("minus", h.bus);
  await flush();
  plus.onSubmit("plus", h.bus);
  await flush();
  assert.deepEqual(h.submits.map((submit) => submit.thinking), ["low", "high"]);
  assert.deepEqual(h.thinkings, [], "per-query levels do not reconfigure the backend session");
});

test("the mode card names the thinking level, and says when it is the backend's", () => {
  const h = withBackends({ active: "ash", thinking: THINKING });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  assert.match(agent!.picker!()!.card!(80).map(strip).join("\n"), /thinking\s+medium \(the backend's\)/);

  const own = withBackends({ active: "ash", thinking: THINKING });
  const [key] = registerAgentModes(own.bus, resolveAgentModes({ agentModes: { ">": { thinking: "low" } } }), { presets: [], call: own.call });
  const card = key!.picker!()!.card!(80).map(strip).join("\n");
  assert.match(card, /thinking\s+low/);
  assert.doesNotMatch(card, /thinking\s+low \(the backend's\)/, "the key has a level of its own");
});

// ── the picks are saved to settings.json ────────────────────────────

test("← ↑/↓ on access then commit: the built-in ? is saved as read-write", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const explain = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call })
    .find((m) => m.trigger === "?")!;
  const picker = explain.picker!()!;
  picker.focus!(-1);
  picker.cycle(1);                          // t → rw
  picker.commit!();
  assert.deepEqual(h.saves, [{ key: "?", access: "rw" }], "only the level that moved");
});

test("commit saves only what changed: history off; nothing when nothing moved; never after Esc", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });

  agent!.picker!()!.commit!();
  assert.deepEqual(h.saves, [], "opened and closed without a change: nothing to write");

  const picker = agent!.picker!()!;
  picker.focus!(-1);
  picker.focus!(-1);                        // h
  picker.cycle(1);                          // h:off
  picker.commit!();
  assert.deepEqual(h.saves, [{ key: ">", history: false }]);

  const undone = agent!.picker!()!;
  undone.focus!(-1);
  undone.focus!(-1);
  undone.cycle(1);                          // back on
  undone.cancel();
  undone.commit!();
  assert.deepEqual(h.saves, [{ key: ">", history: false }], "Esc restored it: nothing to save");
});

test("the jail's web is saved with the access level, and only while it is j", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS, caps: { ash: { ...FULL, jail: true } } });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  picker.focus!(-1);
  picker.cycle(1);                          // rw → r
  picker.cycle(1);                          // r → j, and w appears
  picker.commit!();
  assert.deepEqual(h.saves, [{ key: ">", access: "j" }], "web unchanged: left out");

  const again = agent!.picker!()!;
  again.focus!(-1);                         // w: j, so it sits left of the model
  again.cycle(1);                           // web off
  again.commit!();
  assert.deepEqual(h.saves.at(-1), { key: ">", web: false }, "jailed, so the web goes too");

  const left = agent!.picker!()!;
  left.focus!(-1);                          // w
  left.cycle(1);                            // web back on: a change
  left.focus!(-1);                          // rw
  left.cycle(1);                            // j → t: not jailed any more
  left.commit!();
  assert.deepEqual(h.saves.at(-1), { key: ">", access: "t" }, "with t the web change says nothing");
});

test("a model pick is saved with the backend it was picked on", () => {
  const h = withBackends({ active: "pi", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const picker = agent!.picker!()!;
  picker.cycle(1);                          // pi's first model
  picker.commit!();
  assert.deepEqual(h.saves, [{ key: ">", model: { backend: "pi", id: "deepseek", provider: "mistral" } }]);
});

test("with presets, the preset the picker kept is saved by its label", () => {
  const h = withBackends({ active: "ash" });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: PRESETS, call: h.call,
    initialIdentity: { name: "ash", model: "qwen", provider: "strata" },
  });
  const picker = agent!.picker!()!;
  picker.cycle(1);                          // strata qwen → pi deepseek
  picker.commit!();
  assert.deepEqual(h.saves, [{ key: ">", preset: "pi deepseek" }]);
});

test("an alias key saves under the key it opens: # on >", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({ agentModes: { "#": ">" } }), { presets: [], call: h.call });
  const picker = agent!.picker!("#")!;
  picker.focus!(-1);
  picker.cycle(1);
  picker.commit!();
  assert.deepEqual(h.saves, [{ key: ">", access: "r" }], "the settings entry is the mode's own key");
});

test("a key's color setting colours its mode; a colour no terminal knows warns and is dropped", () => {
  const modes = resolveAgentModes({ agentModes: { "?": { color: " orange " } } });
  assert.equal(modes[1]!.color, "orange", "kept as typed, trimmed");
  const h = withBackends({ active: "ash" });
  const [, explain] = registerAgentModes(h.bus, modes, { presets: [], call: h.call });
  assert.equal(explain!.color, "\x1b[38;5;208m", "the registered mode draws in it");
  assert.equal(registerAgentModes(captureModes().bus, resolveAgentModes({}), { presets: [] })[1]!.color,
    undefined, "no colour: the key's own");

  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (msg: string) => { warnings.push(msg); };
  try {
    const bad = resolveAgentModes({ agentModes: { "?": { color: "oragne" }, ">": { color: "#ff88" } } });
    assert.deepEqual(bad.map((mode) => mode.color), [undefined, undefined], "both are dropped");
    assert.deepEqual(warnings, [
      "[agent-sh] agentModes[\"?\"]: ignoring color \"oragne\" (a name such as orange, or #rrggbb)",
      "[agent-sh] agentModes[\">\"]: ignoring color \"#ff88\" (a name such as orange, or #rrggbb)",
    ], "the order the settings list them in");
  } finally {
    console.warn = warn;
  }
});

test("the card names the colour in a row after history, its swatch drawn in it; the title icon wears it too", () => {
  const h = withBackends({ active: "ash" });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "?": { color: "orange" }, "#": ">" },
  }), { presets: [], call: h.call });
  const own = modes[1]!.picker!()!.card!(100).map(strip).join("\n");
  assert.match(own, /history\s+on/);
  assert.match(own, /colour\s+■ orange/);
  assert.ok(modes[1]!.picker!()!.card!(100).some((line) => line.includes("\x1b[38;5;208m■\x1b[0m orange")),
    "the swatch is drawn in the setting's colour");
  assert.match(modes[1]!.picker!()!.card!(100)[0]!, /agent \? \x1b\[38;5;208m\x1b\[1m\?\x1b\[0m/,
    "the title's icon in the mode's colour");

  // A key with no colour of its own: the row says which one it falls back on.
  const plain = modes[0]!.picker!()!.card!(100).map(strip).join("\n");
  assert.match(plain, /colour\s+■ cyan \(the theme's accent\) \(the key's own\)/);
  const aliased = modes[0]!.picker!("#")!.card!(100).map(strip).join("\n");
  assert.match(aliased, /colour\s+■ magenta \(the key's own\)/, "an alias names its own colour");
});

test("card(key): the mode a key opens, in full whole prompt with { full }; [] for a key no mode has", () => {
  const h = withBackends({ active: "ash" });
  const lines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1} of the mode.`);
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "#": ">", "?": { label: "man", systemPrompt: lines.join("\n") } },
  }), { presets: [], call: h.call });

  // Without `full` the card cuts the instructions after five lines, as Enter shows it.
  const cut = modes.card("?", 80).map(strip).join("\n");
  assert.match(cut, /adds to the backend's own:/);
  assert.ok(cut.includes("Line 4 of the mode."));
  assert.ok(!cut.includes("Line 5 of the mode."), "the fifth line is the cut's own: 1 header + 4 lines");
  assert.match(cut, /… 6 more lines/);

  const full = modes.card("?", 80, { full: true }).map(strip).join("\n");
  for (const line of lines) assert.ok(full.includes(line), `every line of the prompt: ${line}`);
  assert.doesNotMatch(full, /more lines/);

  // An alias gives the card of the mode it opens, drawn with the alias's sign.
  const own = modes.card(">", 80).map(strip).join("\n");
  assert.match(strip(modes.card(">", 80)[0]!), /agent ❯/);
  assert.match(own, /keys\s+>, also #/, "the keys that open it");
  const alias = modes.card("#", 80).map(strip).join("\n");
  assert.match(strip(modes.card("#", 80)[0]!), /agent #/);
  assert.match(alias, /keys\s+>, also #/);

  assert.deepEqual(modes.card("x", 80), [], "no mode has that key");
});

// ── the full card wraps instead of cutting ─────────────────────────

test("card(key, cols, { full: true }) wraps the whole prompt into the box: every word, nothing cut, no line past 80", () => {
  const h = withBackends({ active: "ash" });
  // One line of about 200 characters, its words all distinct, then nine more.
  const long = Array.from({ length: 30 }, (_, i) => `word${String(i + 1).padStart(2, "0")}`).join(" ");
  assert.ok(long.length > 190 && long.length < 230, `about 200 characters: ${long.length}`);
  const lines = [long, ...Array.from({ length: 9 }, (_, i) => `Line ${i + 2} of the prompt.`)];
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "-": { systemPrompt: lines.join("\n") } },
  }), { presets: [], call: h.call });

  const full = modes.card("-", 80, { full: true });
  const text = full.map(strip).join("\n");
  for (const line of lines) {
    for (const word of line.split(" ")) assert.ok(text.includes(word), `every word of the prompt: ${word}`);
  }
  for (const line of lines.slice(1)) assert.ok(text.includes(line), `a line with room to spare stays whole: ${line}`);
  assert.ok(!text.includes(long), "the long line is spread over several rows");
  assert.doesNotMatch(text, /…/, "nothing is cut away and no line is left out");
  for (const line of full) assert.ok(visibleLen(line) <= 80, `no line wider than the box: ${strip(line)}`);

  // Enter's card is the one that still cuts: five lines of the prompt, then a count.
  const cut = strip(modes.card("-", 80).join("\n"));
  assert.match(cut, /… \d+ more lines/);
  assert.match(cut, /word01 .*…/, "the long line is cut");
  assert.ok(!cut.includes("word30"), "and what it leaves out is the end of it");
});

// ── the quest hooks (Esc's tree, ash only) ─────────────────────────

test("the quest hooks ask over the bus while the mode's backend is the active one", () => {
  const h = withBackends({ active: "ash" });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const agent = modes.find((m) => m.trigger === ">")!;

  // Nobody answers agent:get-quests: the pipe keeps its empty list, and that
  // means no quests — the shell keeps the flat list.
  assert.equal(agent.quests!(), undefined);

  const starts: Array<{ fromPromptId: string }> = [];
  const switches: Array<{ id: string; summary?: boolean }> = [];
  h.bus.on("agent:quest-start", (e) => starts.push(e));
  h.bus.on("agent:quest-switch", (e) => switches.push(e));
  assert.equal(agent.questStart!("p1"), true);
  assert.equal(agent.questSwitch!("main", true), true);
  assert.equal(agent.questSwitch!("s1"), true);
  assert.deepEqual(starts, [{ fromPromptId: "p1" }]);
  assert.deepEqual(switches, [{ id: "main", summary: true }, { id: "s1" }], "the summary flag only when asked");

  // ash answers: the tree comes through as it is.
  const tree = [
    { id: "main", parentId: null, forkPromptId: null, prompts: [{ id: "p1", text: "q" }], active: false },
    { id: "s1", parentId: "main", forkPromptId: "p1", prompts: [], active: true },
  ];
  h.bus.onPipe("agent:get-quests", (acc) => ({ ...acc, quests: tree }));
  assert.deepEqual(agent.quests!(), tree);
});

test("the quest hooks are silent while the mode's backend is not the active one", () => {
  const h = withBackends({ active: "pi" });
  const modes = registerAgentModes(
    h.bus,
    resolveAgentModes({ agentModes: { ">": { backend: "ash" } } }),
    { presets: [], call: h.call },
  );
  const agent = modes.find((m) => m.trigger === ">")!;
  const starts: unknown[] = [];
  const switches: unknown[] = [];
  h.bus.on("agent:quest-start", (e) => starts.push(e));
  h.bus.on("agent:quest-switch", (e) => switches.push(e));
  h.bus.onPipe("agent:get-quests", (acc) => ({
    ...acc,
    quests: [{ id: "main", parentId: null, forkPromptId: null, prompts: [], active: true }],
  }));
  assert.equal(agent.quests!(), undefined, "another backend's conversation is not listed");
  assert.equal(agent.questStart!("p1"), false);
  assert.equal(agent.questSwitch!("main"), false);
  assert.deepEqual(starts, [], "no event reaches the wrong backend");
  assert.deepEqual(switches, []);
});

// ── the resume hooks (Esc's saved conversations, ash only) ──────────

test("agent:submit carries the mode's own trigger as its key, also when an alias opened it", () => {
  const h = withBackends({ active: "ash" });
  const modes = registerAgentModes(h.bus, resolveAgentModes({ agentModes: { "#": ">" } }), { presets: [], call: h.call });
  const agent = modes.find((m) => m.trigger === ">")!;
  assert.deepEqual(agent.aliases, ["#"], "the alias opens the same mode");
  const keys: Array<string | undefined> = [];
  h.bus.on("agent:submit", (e) => keys.push(e.key));
  // One onSubmit per mode: the key it sends is the mode's trigger, never the
  // alias that happened to open it (the submit handler does not know it).
  agent.onSubmit("one", h.bus);
  modes.find((m) => m.trigger === "?")!.onSubmit("two", h.bus);
  assert.deepEqual(keys, [">", "?"]);
});

test("the conversation hooks ask over the bus for the mode's key, while its backend is the active one", () => {
  const h = withBackends({ active: "ash" });
  const modes = registerAgentModes(h.bus, resolveAgentModes({ agentModes: { "#": ">" } }), { presets: [], call: h.call });
  const agent = modes.find((m) => m.trigger === ">")!;

  // Nobody answers agent:get-conversations: the pipe keeps its empty list.
  assert.deepEqual(agent.conversations!(), []);

  const asked: Array<string | undefined> = [];
  const saved = [{ id: "c1", key: ">", createdAt: 1, updatedAt: 2, firstPrompt: "q", prompts: 1, sidequests: 0 }];
  h.bus.onPipe("agent:get-conversations", (acc) => {
    asked.push(acc.key);
    return { ...acc, conversations: saved };
  });
  const resumed: string[] = [];
  h.bus.on("agent:resume-conversation", (e) => resumed.push(e.id));
  assert.deepEqual(agent.conversations!(), saved, "ash's answer comes through as it is");
  assert.deepEqual(asked, [">"], "listed under the mode's own trigger, not the alias");
  assert.equal(agent.resumeConversation!("c1"), true);
  assert.deepEqual(resumed, ["c1"]);
});

test("the conversation hooks are silent while the mode's backend is not the active one", () => {
  const h = withBackends({ active: "pi" });
  const modes = registerAgentModes(
    h.bus,
    resolveAgentModes({ agentModes: { ">": { backend: "ash" } } }),
    { presets: [], call: h.call },
  );
  const agent = modes.find((m) => m.trigger === ">")!;
  h.bus.onPipe("agent:get-conversations", (acc) => ({
    ...acc,
    conversations: [{ id: "c1", key: ">", createdAt: 1, updatedAt: 2, firstPrompt: "q", prompts: 1, sidequests: 0 }],
  }));
  const resumed: string[] = [];
  h.bus.on("agent:resume-conversation", (e) => resumed.push(e.id));
  assert.equal(agent.conversations!(), undefined, "another backend's saved conversations are not listed");
  assert.equal(agent.resumeConversation!("c1"), false);
  assert.deepEqual(resumed, [], "no event reaches the wrong backend");
});

// ── a key that runs as a Claude Code agent ──────────────────────────

const AGENT_FULL: BackendCapabilities = { ...FULL, agent: true };

test("agent in settings is trimmed, an empty one is no agent, and it is a need", () => {
  const modes = resolveAgentModes({ agentModes: { "+": { agent: " orchestrator " }, ",": { agent: " " } } });
  assert.equal(modes.find((m) => m.trigger === "+")!.agent, "orchestrator");
  assert.equal(modes.find((m) => m.trigger === ",")!.agent, undefined);
  assert.deepEqual(modeNeeds({ agent: "orchestrator" }), ["agent"]);
  assert.deepEqual(modeNeeds({ agent: "" }), []);
  assert.deepEqual(modeNeeds({}), []);
});

test("a key with agent sends it in agent:submit", async () => {
  const h = withBackends({ active: "claude-code", caps: { ash: FULL, "claude-code": AGENT_FULL } });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "+": { backend: "claude-code", agent: "orchestrator" } },
  }), { presets: [], call: h.call });
  modes.find((m) => m.trigger === "+")!.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits, [{ query: "q", key: "+", agent: "orchestrator" }]);
  assert.deepEqual(h.refusals, []);
  assert.deepEqual(h.activations, [], "already on the key's backend");
});

test("a jailed agent key (j access) is allowed: the query goes out with the agent and the jail", async () => {
  const h = withBackends({ active: "claude-code", caps: { "claude-code": { ...AGENT_FULL, jail: true } } });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "+": { backend: "claude-code", agent: "orchestrator", jail: true } },
  }), { presets: [], call: h.call });
  modes.find((m) => m.trigger === "+")!.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits, [{ query: "q", key: "+", agent: "orchestrator", jail: { web: true } }]);
  assert.deepEqual(h.refusals, []);
});

test("a backend without the agent capability refuses: nothing submitted, an error said", async () => {
  const h = withBackends({ active: "ash", caps: { ash: FULL, pi: {} } });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "+": { backend: "pi", agent: "orchestrator" } },
  }), { presets: [], call: h.call });
  modes.find((m) => m.trigger === "+")!.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits, []);
  assert.match(h.refusals.at(-1)!, /needs a Claude Code agent, which backend "pi" cannot enforce — not sent/);
});

test("ash does not take the query in place of a backend without the agent capability", async () => {
  const h = withBackends({ active: "pi", caps: { pi: {}, ash: FULL } });
  const infos: string[] = [];
  h.bus.on("ui:info", ({ message }) => infos.push(message));
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "+": { agent: "orchestrator" } },
  }), { presets: [], call: h.call });
  const ask = modes.find((m) => m.trigger === "+")!;
  assert.equal(ask.promptInfo!(), undefined, "the prompt does not name ash");
  ask.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.activations, [], "no switch to ash");
  assert.deepEqual(infos, [], "no → ash line");
  assert.deepEqual(h.submits, []);
  assert.match(h.refusals.at(-1)!, /needs a Claude Code agent, which backend "pi" cannot enforce/);
});

test("an agent key with r or t access is refused: agent <name> needs rw or j access, before the capability check", async () => {
  const h = withBackends({ active: "pi", caps: { pi: {}, "claude-code": AGENT_FULL } });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: {
      "+": { backend: "claude-code", agent: "orchestrator", readOnly: true },
      ",": { backend: "pi", agent: "orchestrator", terminalOnly: true },
    },
  }), { presets: [], call: h.call });
  const mode = (t: string) => modes.find((m) => m.trigger === t)!;
  mode("+").onSubmit("q", h.bus);
  await flush();
  mode(",").onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits, []);
  assert.deepEqual(h.refusals, [
    "agent orchestrator needs rw or j access",
    "agent orchestrator needs rw or j access",
  ], "pi cannot enforce terminal-only or an agent either, but the access refusal comes first");
});

test("an agent key gets no terminal helper prompt with history on; its own systemPrompt still goes along", async () => {
  const h = withBackends({ active: "claude-code", caps: { "claude-code": AGENT_FULL } });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: {
      "+": { backend: "claude-code", agent: "orchestrator" },
      ",": { backend: "claude-code", agent: "orchestrator", systemPrompt: "Mine." },
    },
  }), { presets: [], call: h.call });
  const mode = (t: string) => modes.find((m) => m.trigger === t)!;
  mode(">").onSubmit("plain", h.bus);
  mode("+").onSubmit("agent", h.bus);
  mode(",").onSubmit("own", h.bus);
  await flush();
  assert.deepEqual(h.helped, ["plain"], "only the key without an agent gets the helper");
  assert.deepEqual(h.explained, []);
  assert.deepEqual(h.submits, [
    { query: "plain", key: ">" },
    { query: "agent", key: "+", agent: "orchestrator" },
    { query: "own", key: ",", agent: "orchestrator", systemPrompt: { text: "Mine.", mode: "append" } },
  ]);
});

test("rewindPoints and rewind carry the mode's agent; a key without one sends none", () => {
  const h = withBackends({ active: "claude-code", caps: { "claude-code": AGENT_FULL } });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "+": { backend: "claude-code", agent: "orchestrator" } },
  }), { presets: [], call: h.call });
  const ask = modes.find((m) => m.trigger === "+")!;
  const plain = modes.find((m) => m.trigger === ">")!;

  const asked: Array<string | undefined> = [];
  h.bus.onPipe("agent:get-prompts", (acc) => {
    asked.push(acc.agent);
    return { ...acc, prompts: [{ id: "p1", text: "q" }] };
  });
  const rewound: Array<{ id: string; agent?: string }> = [];
  h.bus.on("agent:rewind", (e) => rewound.push(e));

  assert.deepEqual(ask.rewindPoints!(), [{ id: "p1", text: "q" }]);
  assert.equal(ask.rewind!("p1"), true);
  assert.deepEqual(plain.rewindPoints!(), [{ id: "p1", text: "q" }]);
  assert.equal(plain.rewind!("p1"), true);
  assert.deepEqual(asked, ["orchestrator", undefined]);
  assert.deepEqual(rewound, [{ id: "p1", agent: "orchestrator" }, { id: "p1" }]);
});

// ── ← agent: the Claude Code agent left of the model ─────────────────

const AGENT_LISTS = { "claude-code": ["orchestrator", "reviewer"] };

test("the agent segment shows where an agent can take effect (rw, j) and hides in r, t and on a backend without the capability", () => {
  const h = withBackends({
    active: "claude-code",
    caps: { "claude-code": { ...AGENT_FULL, jail: true }, ash: FULL, pi: {} },
    agents: AGENT_LISTS,
  });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: {
      "-": { backend: "claude-code", jail: true },
      ",": { backend: "claude-code", readOnly: true },
      "+": { backend: "pi" },
    },
  }), { presets: [], call: h.call });
  const segs = (trigger: string): string[] =>
    segmentTexts(modes.find((m) => m.trigger === trigger)!.picker!()!);
  assert.deepEqual(segs(">"), ["h:on", "rw", "agent:none"], "rw on a backend with the capability: shows, left of the model");
  assert.deepEqual(segs("-"), ["h:on", "j", "w:on", "agent:none"], "jailed (j): shows too");
  assert.deepEqual(segs(","), ["h:on", "r"], "read-only: an agent needs rw or j, so it hides");
  assert.deepEqual(segs("?"), ["h:on", "t"], "terminal-only: hides");
  assert.deepEqual(segs("+"), ["h:on", "rw"], "pi has no agent capability: hides");
  const segments = modes.find((m) => m.trigger === ">")!.picker!()!.segments!();
  assert.ok(segments.every((s) => !s.after), "drawn left of the model, not after it like the thinking level");
});

test("with an agent set the segment shows muted where the agent cannot take effect, and can be set back to none", () => {
  const h = withBackends({
    active: "claude-code",
    caps: { "claude-code": AGENT_FULL, ash: FULL, pi: {} },
    agents: AGENT_LISTS,
  });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: {
      "+": { backend: "claude-code", agent: "orchestrator" },
      "-": { backend: "claude-code", agent: "orchestrator", readOnly: true },
      ",": { backend: "pi", agent: "orchestrator" },
    },
  }), { presets: [], call: h.call });
  const segs = (trigger: string): string[] =>
    segmentTexts(modes.find((m) => m.trigger === trigger)!.picker!()!);
  assert.deepEqual(segs("+"), ["h:on", "rw", "agent:orchestrator"], "rw on a backend that runs agents: not muted");
  assert.deepEqual(segs("-"), ["h:on", "r", "agent:orchestrator!"], "read-only: muted, the access refuses the agent");
  assert.deepEqual(segs(","), ["h:on", "rw", "agent:orchestrator!"], "pi cannot run agents: muted");

  // A muted agent can still be set back to none, and that is saved.
  const picker = modes.find((m) => m.trigger === "-")!.picker!()!;
  picker.focus!(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "r", "[agent:orchestrator]!"]);
  picker.cycle(-1);                                  // orchestrator → none
  picker.commit!();
  assert.deepEqual(h.saves, [{ key: "-", agent: "" }], "none is saved as \"\"");
  assert.deepEqual(segs("-"), ["h:on", "r"], "with none set and the access r, a fresh picker hides the segment");
});

test("↑/↓ on the agent segment steps none → the backend's agents → the agents keys name, and wraps", () => {
  const h = withBackends({
    active: "claude-code",
    caps: { "claude-code": AGENT_FULL },
    agents: AGENT_LISTS,
  });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "+": { backend: "claude-code", agent: "designer" }, ",": { agent: "reviewer" } },
  }), { presets: [], call: h.call });
  const picker = modes.find((m) => m.trigger === ">")!.picker!()!;
  assert.equal(picker.focus!(-1), true, "← from the model reaches the agent segment");
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[agent:none]"]);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[agent:orchestrator]"], "none → the backend's first agent");
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[agent:reviewer]"]);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[agent:designer]"],
    "then an agent only a key of the registration names (reviewer, already listed, is not repeated)");
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[agent:none]"], "wraps back to none");
  picker.cycle(-1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[agent:designer]"], "↑ goes the other way");
  assert.equal(picker.focus!(1), true, "→ back to the model");
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "agent:designer"]);
  assert.equal(picker.focus!(1), false, "→ past the model closes the picker, as before");
});

test("typing on the agent segment filters the list the way the model search does", () => {
  const h = withBackends({
    active: "claude-code",
    caps: { "claude-code": AGENT_FULL },
    agents: AGENT_LISTS,
  });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "+": { backend: "claude-code", agent: "designer" } },
  }), { presets: [], call: h.call });
  const picker = modes.find((m) => m.trigger === ">")!.picker!()!;
  picker.focus!(-1);                                 // ← from the model to the agent segment

  assert.equal(picker.search!("des"), true, "typing on the agent segment searches it");
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[agent:designer]"], "the first match is picked");
  assert.deepEqual(picker.choices!().map((c) => [c.name, c.selected, c.match]), [["designer", true, [0, 3]]],
    "choices lists the match, with where the name matched");
  assert.equal(picker.cycle(1), false, "one match: ↑/↓ cannot step off it");

  assert.equal(picker.search!(""), true, "an empty search lists all again");
  assert.deepEqual(picker.choices!().map((c) => c.name), ["none", "orchestrator", "reviewer", "designer"]);
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[agent:none]"], "↓ from the last wraps to none");
  picker.cycle(1);
  assert.deepEqual(segmentTexts(picker), ["h:on", "rw", "[agent:orchestrator]"]);

  picker.search!("rev");
  assert.deepEqual(picker.choices!().map((c) => [c.name, c.selected]), [["reviewer", true]], "the matches only");
  assert.equal(picker.cycle(-1), false, "↑ cannot step off the one match");

  picker.focus!(-1);                                 // ← to rw
  assert.equal(picker.search!("x"), false, "a switch other than the model or agent is not searched");
  assert.deepEqual(picker.choices!(), []);
});

test("commit saves the agent picked and \"\" going back to none; Esc restores it", () => {
  const h = withBackends({
    active: "claude-code",
    caps: { "claude-code": AGENT_FULL },
    agents: AGENT_LISTS,
  });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  const agent = modes.find((m) => m.trigger === ">")!;

  const picker = agent.picker!()!;
  picker.focus!(-1);
  picker.cycle(1);                                   // none → orchestrator
  picker.commit!();
  assert.deepEqual(h.saves, [{ key: ">", agent: "orchestrator" }]);

  const back = agent.picker!()!;
  back.focus!(-1);
  assert.deepEqual(segmentTexts(back), ["h:on", "rw", "[agent:orchestrator]"], "the kept pick is the mode's now");
  back.cycle(-1);                                    // orchestrator → none
  back.commit!();
  assert.deepEqual(h.saves.at(-1), { key: ">", agent: "" }, "none is saved as \"\"");

  const esc = agent.picker!()!;
  esc.focus!(-1);
  esc.cycle(1);                                      // none → orchestrator
  esc.cancel();
  assert.equal(h.saves.length, 2, "Esc writes nothing");
  assert.deepEqual(segmentTexts(agent.picker!()!), ["h:on", "rw", "agent:none"], "Esc restores the agent from before ←");
});

test("the mode card names the agent, the agent's own model and prompt, and why an agent cannot take effect", () => {
  const h = withBackends({
    active: "claude-code",
    caps: { "claude-code": AGENT_FULL, ash: FULL, pi: {} },
    agents: AGENT_LISTS,
  });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: {
      "+": { backend: "claude-code", agent: "orchestrator" },
      "-": { backend: "claude-code", agent: "orchestrator", readOnly: true },
      ",": { backend: "pi", agent: "orchestrator" },
    },
  }), { presets: [], call: h.call });
  const card = (trigger: string): string =>
    modes.find((m) => m.trigger === trigger)!.picker!()!.card!(80).map(strip).join("\n");

  const ok = card("+");
  assert.match(ok, /agent\s+orchestrator/);
  assert.match(ok, /model\s+the agent's own \(orchestrator\)/, "the agent file's model applies, not the backend's");
  assert.match(ok, /prompt\s+the agent's own \(orchestrator\)/, "no terminal helper for an agent key");

  const plain = card(">");
  assert.match(plain, /agent\s+none — Claude Code's own main agent/);
  assert.match(plain, /model\s+the backend's current model/);
  assert.match(plain, /prompt\s+terminal helper, added to the backend's own/);

  const refused = card("-");
  assert.match(refused, /agent\s+orchestrator — needs rw or j access, queries are refused/);
  assert.ok(refused.indexOf("the agent's own (orchestrator)") < refused.indexOf("orchestrator — needs rw or j access"),
    "the agent row comes after the model row");

  const noCaps = card(",");
  assert.match(noCaps, /agent\s+orchestrator — pi cannot run agents, queries are refused/);
});

// ── the compare prompt (>>) ──────────────────────────────────────

test("resolveAgentModes skips >> silently: no warning, not a mode, not in SAFE_TRIGGERS", () => {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (msg: string) => { warnings.push(msg); };
  try {
    const modes = resolveAgentModes({
      agentModes: { ">>": { backend: "ash", provider: "mistral-api", model: "zai-glm-5-4" } },
    });
    assert.deepEqual(modes.map((m) => m.trigger), [">", "?"], ">> is not a mode");
    assert.deepEqual(warnings, [], "no warning for >>");
    assert.ok(!SAFE_TRIGGERS.includes(COMPARE_KEY), ">> is not a safe trigger");
  } finally {
    console.warn = warn;
  }
});

test("resolveCompareSetting: on without an entry, so ← in the prompt can write it; only false is off; an entry keeps its fields", () => {
  assert.deepEqual(resolveCompareSetting({}), {}, "no entry: on, no model");
  assert.equal(resolveCompareSetting({ agentModes: { ">>": false } }), false, "false: off");
  assert.deepEqual(resolveCompareSetting({ agentModes: { ">>": true } }), {}, "true: on, no model");
  assert.deepEqual(resolveCompareSetting({ agentModes: { ">>": {} } }), {}, "{}: on, no model");
  assert.deepEqual(
    resolveCompareSetting({ agentModes: { ">>": { backend: "ash", provider: "mistral-api", model: "glm" } } }),
    { backend: "ash", provider: "mistral-api", model: "glm" },
  );
  // A provider without a model is kept as is; the mode warns at registration.
  assert.deepEqual(resolveCompareSetting({ agentModes: { ">>": { provider: "mistral-api" } } }),
    { provider: "mistral-api" });
});

test("the compare mode is registered only when >> is enabled; > gets firstKeyOpens", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });

  // No setting passed: no compare mode, no firstKeyOpens.
  const off = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  assert.deepEqual(off.map((m) => m.id), ["agent", "agent-3f"], "only > and ?");
  assert.equal(off.find((m) => m.id === "agent")!.firstKeyOpens, undefined);

  // Enabled with an explicit entry.
  const h2 = withBackends({ active: "ash", models: MODEL_LISTS });
  const on = registerAgentModes(h2.bus, resolveAgentModes({}), {
    presets: [], call: h2.call, compare: { model: "qwen", provider: "strata" },
  });
  const ids = on.map((m) => m.id);
  assert.ok(ids.includes(COMPARE_MODE_ID), "agent-compare is registered");
  const agent = on.find((m) => m.id === "agent")!;
  assert.deepEqual(agent.firstKeyOpens, { key: ">", mode: COMPARE_MODE_ID });
  const compare = on.find((m) => m.id === COMPARE_MODE_ID)!;
  assert.equal(compare.trigger, COMPARE_KEY);
  assert.equal(compare.promptIcon, "❯❯", "the sign of > twice");
  assert.equal(agent.indicator, "●");
  assert.equal(compare.indicator, "○", "read-only, also when > may write");
  assert.equal(compare.emptyBackspace?.mode, "agent", "Backspace goes back to >");
  assert.equal(compare.emptyBackspace?.event, "agent:compare-end");
  assert.equal(compare.plainEscape, true);
  assert.equal(compare.queueNotSteer, true);
  assert.equal(compare.returnToSelf, true);

  // false turns it off even when passed explicitly.
  const h3 = withBackends({ active: "ash", models: MODEL_LISTS });
  const disabled = registerAgentModes(h3.bus, resolveAgentModes({}), { presets: [], call: h3.call, compare: false });
  assert.ok(!disabled.some((m) => m.id === COMPARE_MODE_ID), "false: no compare mode");
  assert.equal(disabled.find((m) => m.id === "agent")!.firstKeyOpens, undefined);
});

test(">> submit: compare:turn before agent:submit, read-only, compare field, key is >", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const turns: Array<{ query: string; first: string; second: string }> = [];
  h.bus.on("compare:turn", (e) => turns.push(e));
  const order: string[] = [];
  h.bus.on("compare:turn", () => order.push("turn"));
  h.bus.on("agent:submit", () => order.push("submit"));

  const modes = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [], call: h.call, compare: { model: "qwen", provider: "strata" },
  });
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "deepseek", provider: "mistral" });

  compare.onSubmit("why did it fail", h.bus);
  await flush();

  assert.deepEqual(order, ["turn", "submit"], "compare:turn right before agent:submit");
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.query, "why did it fail");
  assert.match(turns[0]!.first, /deepseek/, "the first model's display name");
  assert.match(turns[0]!.second, /qwen/, "the second model's display name");

  const submit = h.submits.at(-1)!;
  assert.equal(submit.key, ">", "the conversation is >'s, not >>'s");
  assert.equal(submit.readOnly, true, "always read-only");
  assert.equal(submit.terminalOnly, undefined);
  assert.deepEqual(submit.compare, { id: "qwen", provider: "strata" });
  assert.equal(submit.query, "why did it fail");
});

test(">> submit: terminal-only when > is terminal-only", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { ">": { terminalOnly: true } },
  }), { presets: [], call: h.call, compare: { model: "qwen", provider: "strata" } });
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "deepseek", provider: "mistral" });

  compare.onSubmit("what does this mean", h.bus);
  await flush();
  const submit = h.submits.at(-1)!;
  assert.equal(submit.terminalOnly, true, "terminal-only like >");
  assert.equal(submit.readOnly, undefined, "not read-only on top of terminal-only");
  assert.deepEqual(submit.compare, { id: "qwen", provider: "strata" });
});

test(">> submit: refused when > does not ask ash", async () => {
  const h = withBackends({ active: "pi", models: MODEL_LISTS });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [], call: h.call, compare: { model: "qwen", provider: "strata" },
  });
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;

  compare.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits, [], "nothing sent");
  assert.match(h.refusals.at(-1)!, /two ash models, but > asks pi/);
  assert.match(h.refusals.at(-1)!, /\/settings keys > backend ash/);
});

test(">> submit: refused when there is no second model to ask", async () => {
  // ash lists only one model, which is the first agent's: no second model.
  const h = withBackends({
    active: "ash",
    models: { ash: [{ id: "deepseek", provider: "mistral" }] },
  });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [], call: h.call, compare: {},
  });
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "deepseek", provider: "mistral" });

  compare.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits, [], "nothing sent");
  assert.match(h.refusals.at(-1)!, /needs a second ash model/);
  assert.match(h.refusals.at(-1)!, /Add another/);
});

test(">> submit: a saved model no longer offered is a clear error, not a silent other model", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [], call: h.call, compare: { model: "gone-model", provider: "mistral" },
  });
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "deepseek", provider: "mistral" });

  compare.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits, [], "nothing sent");
  assert.match(h.refusals.at(-1)!, /gone-model is no longer offered/);
  assert.match(h.refusals.at(-1)!, /pick another with ←/);
});

test(">> without an entry: the second model is the first ash model that is not the first agent's", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [], call: h.call, compare: {},
  });
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;
  // The first agent is on deepseek (ash's first model): the second is qwen.
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "deepseek", provider: "mistral" });

  compare.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits.at(-1)!.compare, { id: "qwen", provider: "strata" },
    "the first ash model that is not deepseek");

  // The first agent on qwen: the second is deepseek.
  const h2 = withBackends({ active: "ash", models: MODEL_LISTS });
  const modes2 = registerAgentModes(h2.bus, resolveAgentModes({}), {
    presets: [], call: h2.call, compare: {},
  });
  const compare2 = modes2.find((m) => m.id === COMPARE_MODE_ID)!;
  h2.bus.emit("agent:info", { name: "ash", version: "t", model: "qwen", provider: "strata" });
  compare2.onSubmit("q", h2.bus);
  await flush();
  assert.deepEqual(h2.submits.at(-1)!.compare, { id: "deepseek", provider: "mistral" });
});

test(">> with a model but no provider: the provider is found by the model's id", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [], call: h.call, compare: { model: "qwen" },
  });
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "deepseek", provider: "mistral" });

  compare.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits.at(-1)!.compare, { id: "qwen", provider: "strata" },
    "strata found as qwen's provider in ash's list");
});

test(">> promptInfo names both models; the picker steps the second and saves with key >>", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [], call: h.call, compare: { model: "qwen", provider: "strata" },
  });
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "deepseek", provider: "mistral" });

  const info = strip(compare.promptInfo!()!);
  assert.match(info, /ash \(mistral\/deepseek \+ strata\/qwen\)/, "both models named");

  // The picker steps through ash's models.
  const picker = compare.picker!()!;
  assert.ok(picker, "ash lists models, so >> has a picker");
  picker.cycle(1);
  const afterPick = strip(compare.promptInfo!()!);
  assert.match(afterPick, /deepseek \+ mistral\/deepseek|deepseek \+ strata\/qwen/, "the second model moved");

  // Commit saves with the key ">>".
  picker.commit!();
  const save = h.saves.at(-1);
  assert.ok(save, "a save was emitted");
  assert.equal(save!.key, COMPARE_KEY);
  assert.ok(save!.model, "the model is saved");
  assert.equal(save!.model!.backend, "ash");

  // Esc undoes.
  const before = strip(compare.promptInfo!()!);
  const esc = compare.picker!()!;
  esc.cycle(1);
  esc.cancel();
  assert.equal(strip(compare.promptInfo!()!), before, "Esc restores the second model");
});

test(">> picker: typing searches ash's models; the card shows both models and read-only", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [], call: h.call, compare: {},
  });
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "deepseek", provider: "mistral" });

  const picker = compare.picker!()!;
  assert.equal(picker.search!("qwen"), true);
  const choices = picker.choices!();
  assert.deepEqual(choices.map((c) => c.name), ["strata/qwen"], "only the match");
  assert.equal(choices[0]!.selected, true, "the first match is picked");

  const card = picker.card!(80).map(strip).join("\n");
  assert.match(card, /first\s+mistral\/deepseek/);
  assert.match(card, /second\s+strata\/qwen/);
  assert.match(card, /both read-only/);
});

test(">> shares >'s live state: a model picked with ← in > is the first agent's model in >>", async () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  const modes = registerAgentModes(h.bus, resolveAgentModes({}), {
    presets: [], call: h.call, compare: {},
  });
  const agent = modes.find((m) => m.id === "agent")!;
  const compare = modes.find((m) => m.id === COMPARE_MODE_ID)!;
  h.bus.emit("agent:info", { name: "ash", version: "t", model: "deepseek", provider: "mistral" });

  // Pick qwen as >'s model via its picker.
  const agentPicker = agent.picker!()!;
  agentPicker.cycle(1); // deepseek → qwen
  agentPicker.commit!();

  // The compare prompt now shows qwen as the first model.
  const info = strip(compare.promptInfo!()!);
  assert.match(info, /strata\/qwen \+ mistral\/deepseek/, "first is the picked model, second is the other");

  compare.onSubmit("q", h.bus);
  await flush();
  // The submit switches >'s model (qwen) and asks deepseek as the second.
  assert.deepEqual(h.submits.at(-1)!.compare, { id: "deepseek", provider: "mistral" });
});

test("mountAgentModes: a changed >> entry takes effect at once; dispose takes >> back", () => {
  const h = withBackends({ active: "ash", models: MODEL_LISTS });
  /** The modes registered now: register adds, unregister removes. */
  const live = new Map<string, InputModeConfig>();
  h.bus.on("input-mode:register", (m) => live.set(m.id, m));
  h.bus.on("input-mode:unregister", ({ id }) => live.delete(id));
  let settings: Parameters<typeof resolveAgentModes>[0] = {};
  const mounted = mountAgentModes(h.bus, () => settings, { call: h.call });
  assert.ok(live.has(COMPARE_MODE_ID), "on without an entry");

  settings = { agentModes: { ">>": { model: "qwen", provider: "strata" } } };
  mounted.reload();
  assert.ok(live.has(COMPARE_MODE_ID), "on after reload with an entry");
  assert.deepEqual(live.get("agent")!.firstKeyOpens, { key: ">", mode: COMPARE_MODE_ID });

  settings = { agentModes: { ">>": false } };
  mounted.reload();
  assert.ok(!live.has(COMPARE_MODE_ID), "off again with false");
  assert.equal(live.get("agent")!.firstKeyOpens, undefined, "and > no longer opens it");
});
