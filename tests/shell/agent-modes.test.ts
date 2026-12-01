import test from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../../src/core/event-bus.js";
import { registerAgentModes, resolveAgentModes } from "../../src/shell/agent-modes.js";
import type { InputModeConfig } from "../../src/shell/host-types.js";

function captureModes() {
  const bus = new EventBus();
  const modes: InputModeConfig[] = [];
  const switches: Array<{ id: string; provider: string; persist?: boolean }> = [];
  const submits: Array<{ query: string; readOnly?: boolean }> = [];
  bus.on("input-mode:register", (mode) => modes.push(mode));
  bus.on("config:switch-model", (event) => switches.push(event));
  bus.on("agent:submit", (event) => submits.push(event));
  return { bus, modes, switches, submits };
}

test("no agentModes setting keeps the historical single > mode", () => {
  const modes = resolveAgentModes({});
  assert.deepEqual(modes.map((mode) => mode.trigger), [">"]);
  assert.equal(modes[0]!.promptIcon, "❯");
});

test("extra triggers are added while > stays available unless explicitly disabled", () => {
  const modes = resolveAgentModes({
    agentModes: {
      '"': { provider: "zai", model: "glm" },
      "'": { provider: "deepseek", model: "deepseek-chat" },
    },
  });
  assert.deepEqual(modes.map((mode) => mode.trigger), [">", '"', "'"]);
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
  assert.deepEqual(h.submits, [{ query: "use glm" }]);

  h.modes.find((mode) => mode.trigger === "?")!.onSubmit("why did it fail", h.bus);
  assert.deepEqual(h.switches[1], { id: "deepseek-chat", provider: "deepseek", persist: false });
  assert.deepEqual(h.submits[1], { query: "why did it fail", readOnly: true });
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
  assert.deepEqual(h.submits, [{ query: "hello" }]);
});

// ── Presets, capabilities, system prompts ──────────────────────────

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentPresets } from "../../src/shell/agent-modes.js";
import type { BackendCapabilities } from "../../src/core/event-bus.js";

const FULL: BackendCapabilities = { readOnly: true, terminalOnly: true, systemPrompt: true };

/**
 * A fake registry with two backends. Switching a model answers with
 * agent:info like real backends do (ash synchronously, pi later).
 */
function withBackends(opts: { active?: string; caps?: Record<string, BackendCapabilities>; asyncModelSwitch?: boolean; rejectModels?: string[] } = {}) {
  const h = captureModes();
  const caps = opts.caps ?? { ash: FULL, "claude-code": FULL, pi: {} };
  let active = opts.active ?? "ash";
  const activations: string[] = [];
  const errors: string[] = [];
  const refusals: string[] = [];
  h.bus.on("ui:error", ({ message }) => errors.push(message));
  h.bus.on("agent:error", ({ message }) => refusals.push(message));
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
    return undefined;
  };
  return { ...h, call, activations, errors, refusals, get active() { return active; } };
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
  assert.deepEqual(h.submits, [{ query: "hi" }]);
});

test("without presets the arrows fall through to history and the prompt keeps backend info", () => {
  const h = withBackends();
  const [agent] = registerAgentModes(h.bus, resolveAgentModes({}), { presets: [], call: h.call });
  assert.equal(agent!.onArrow, undefined);
  assert.equal(agent!.promptInfo, undefined);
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
  assert.deepEqual(h.submits, [{ query: "which flag?", readOnly: true }]);
});

test("a restricted mode is refused, not run unrestricted, on a backend that cannot enforce it", async () => {
  const h = withBackends({ active: "pi" });
  const modes = registerAgentModes(h.bus, resolveAgentModes({
    agentModes: { "?": { readOnly: true }, "#": { terminalOnly: true }, ",": { systemPrompt: "be terse" } },
  }), { presets: [], call: h.call });
  for (const trigger of ["?", "#", ","]) modes.find((m) => m.trigger === trigger)!.onSubmit("q", h.bus);
  await flush();
  assert.deepEqual(h.submits, []);
  assert.equal(h.refusals.length, 3);
  assert.match(h.refusals[0]!, /read-only.*backend "pi" cannot enforce/);
  assert.match(h.refusals[1]!, /terminal-only/);
  assert.match(h.refusals[2]!, /a system prompt/);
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
    { query: "why did that fail", terminalOnly: true },
    { query: "list ports", readOnly: true, systemPrompt: { text: "Answer with one command.", mode: "append" } },
    { query: "list ports", readOnly: true, systemPrompt: { text: "Answer with one command and explain each flag.", mode: "append" } },
    { query: "hi", systemPrompt: { text: "Only this.", mode: "replace" } },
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
  assert.deepEqual(h.submits, [{ query: "hi" }]);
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
