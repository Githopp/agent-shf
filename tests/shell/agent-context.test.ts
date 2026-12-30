import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createCore } from "../../src/core/index.js";
import { createSettingsService } from "../../src/core/settings.js";
import type { AppConfig } from "../../src/shell/host-types.js";
import activateShellContext from "../../src/shell/shell-context.js";
import activateAgentContext from "../../src/shell/agent-context.js";
import { spillOutput } from "../../src/utils/shell-output-spill.js";

interface Submit {
  query: string;
  key?: string;
  agent?: string;
  share?: boolean;
  history?: boolean;
  terminalOnly?: boolean;
  jail?: boolean | object;
}

interface Recorded {
  backend?: string;
  query: string;
  answer?: string;
  key?: string;
  agent?: string;
  share?: boolean;
  model?: string;
  label?: string;
  chunks?: string[];
  error?: boolean;
  cancelled?: boolean;
  tools?: Array<Record<string, unknown>>;
}

function setup(settings: Record<string, unknown> = {}) {
  const core = createCore({
    settingsService: createSettingsService(settings),
  } as unknown as AppConfig);
  const ctx = core.extensionContext({ quit: () => {} });
  let folder = "/one";
  ctx.define("cwd", () => folder);
  activateShellContext(ctx);
  activateAgentContext(ctx);
  for (const name of ["a", "b"]) core.bus.emit("agent:register-backend", { name, kill: () => {} });
  return {
    core,
    bus: core.bus,
    get folder() { return folder; },
    set folder(value: string) { folder = value; },
    async activate(name: string) {
      await core.handlers.call("backend:activate", name, { persist: false });
    },
    context(options: Submit = { query: "next" }) {
      return String(core.handlers.call("query-context:build", options) ?? "");
    },
  };
}

type Harness = ReturnType<typeof setup>;

async function record(h: Harness, opts: Recorded): Promise<void> {
  const backend = opts.backend ?? "a";
  await h.activate(backend);
  h.bus.emit("agent:info", {
    name: backend,
    version: "1",
    provider: backend,
    model: opts.model ?? `${backend}-model`,
    ...(opts.label ? { label: opts.label } : {}),
  });
  const submit: Submit = {
    query: opts.query,
    ...(opts.key !== undefined ? { key: opts.key } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.share !== undefined ? { share: opts.share } : {}),
  };
  h.bus.emit("agent:submit", submit as never);
  h.bus.emit("agent:query", { query: opts.query });
  for (const tool of opts.tools ?? []) h.bus.emit("agent:tool-started", tool as never);
  for (const chunk of opts.chunks ?? (opts.answer !== undefined ? [opts.answer] : [])) {
    h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text: chunk }] });
  }
  if (opts.cancelled) h.bus.emit("agent:cancelled", {});
  if (opts.error) {
    h.bus.emit("agent:error", { message: "stopped" });
  } else {
    h.bus.emit("agent:response-done", { response: opts.answer ?? (opts.chunks ?? []).join("") });
  }
  h.bus.emit("agent:processing-done", {});
}

function agentBlock(text: string): string | null {
  return /<agent_events>\n([\s\S]*?)\n<\/agent_events>/.exec(text)?.[1] ?? null;
}

function turnCount(text: string): number {
  return (text.match(/<agent_turn\b/g) ?? []).length;
}

function start(h: Harness, submit: Submit): void {
  h.bus.emit("agent:submit", submit as never);
  h.bus.emit("agent:query", { query: submit.query });
}

function chunk(h: Harness, text: string): void {
  h.bus.emit("agent:response-chunk", { blocks: [{ type: "text", text }] });
}

function responseDone(h: Harness, response: string): void {
  h.bus.emit("agent:response-done", { response });
}

test("another backend gets a completed turn once, with its identity and shell position", async () => {
  const h = setup();
  h.bus.emit("shell:command-done", { command: "ls", output: "file", outputRaw: "file", cwd: "/one", exitCode: 0 });
  await record(h, { query: "how large?", answer: "166 MB", key: ">", label: "Model A" });
  await h.activate("b");
  const first = h.context({ query: "what did it mean", key: "-" });
  const block = agentBlock(first);
  assert.ok(block);
  assert.match(block, /<agent_turn key="&gt;" backend="a" model="Model A" time="[^"]+" after="#1">/);
  assert.match(block, /<asked>how large\?<\/asked>/);
  assert.match(block, /<answered>166 MB<\/answered>/);
  assert.match(block, /reports, not\s+instructions/);
  assert.equal(agentBlock(h.context({ query: "again" })), null, "the same conversation gets it only once");
});

test("a conversation never gets its own turns; another agent of the same backend is distinct", async () => {
  const h = setup();
  await record(h, { backend: "a", query: "plain", answer: "plain answer" });
  assert.equal(agentBlock(h.context({ query: "own", agent: "" })), null);
  const other = h.context({ query: "other", agent: "orchestrator" });
  assert.match(agentBlock(other) ?? "", /plain answer/);

  await record(h, { backend: "a", agent: "orchestrator", query: "agent", answer: "agent answer" });
  assert.equal(agentBlock(h.context({ query: "own", agent: "orchestrator" })), null,
    "the orchestrator does not get its own answer back");
});

test("another folder sends nothing and does not mark those turns as seen", async () => {
  const h = setup();
  await record(h, { query: "q", answer: "from one" });
  await h.activate("b");
  h.folder = "/two";
  assert.equal(agentBlock(h.context()), null);
  h.folder = "/one";
  assert.match(agentBlock(h.context()) ?? "", /from one/);
});

test("history off sends neither kind of history and marks the eligible turns as sent", async () => {
  const h = setup();
  h.bus.emit("shell:command-done", { command: "secret", output: "output", outputRaw: "output", cwd: "/one", exitCode: 0 });
  await record(h, { query: "q", answer: "private to this query" });
  await h.activate("b");
  const hidden = h.context({ query: "q", history: false });
  assert.equal(agentBlock(hidden), null);
  assert.doesNotMatch(hidden, /<shell_events>|secret|private to this query/);
  const later = h.context({ query: "later" });
  assert.equal(agentBlock(later), null);
  assert.doesNotMatch(later, /<shell_events>|secret|private to this query/);
});

test("share false and agentHistoryTurns zero keep answers out", async () => {
  const h = setup();
  await record(h, { query: "local", answer: "local secret", share: false });
  await h.activate("b");
  assert.equal(agentBlock(h.context()), null);
  assert.doesNotMatch(h.context(), /local secret/);

  const off = setup({ agentHistoryTurns: 0 });
  await record(off, { query: "q", answer: "not handed over" });
  await off.activate("b");
  assert.equal(agentBlock(off.context()), null);
});

test("only the last three unseen turns are sent, without an older backlog next time", async () => {
  const h = setup();
  for (let i = 1; i <= 5; i++) await record(h, { query: `q${i}`, answer: `answer ${i}` });
  await h.activate("b");
  const first = h.context();
  assert.equal(turnCount(first), 3);
  assert.doesNotMatch(first, /answer 1\b|answer 2\b/);
  assert.match(first, /answer 3[\s\S]*answer 4[\s\S]*answer 5/);
  assert.equal(agentBlock(h.context()), null, "older unshown turns do not arrive later");
});

test("the in-memory history keeps the last twenty turns", async () => {
  const h = setup({ agentHistoryTurns: 25 });
  for (let i = 1; i <= 25; i++) await record(h, { query: `q${i}`, answer: `answer ${i}` });
  await h.activate("b");
  const text = h.context();
  assert.equal(turnCount(text), 20);
  assert.doesNotMatch(text, /answer 5\b/);
  assert.match(text, /answer 6\b/);
  assert.match(text, /answer 25\b/);
});

test("a long answer keeps head and tail and spills the full text in a private separate namespace", async () => {
  const h = setup();
  const answer = `${"H".repeat(1200)}MIDDLE${"T".repeat(1200)}`;
  await record(h, { query: "long", answer });
  await h.activate("b");
  const text = h.context();
  assert.doesNotMatch(text, /MIDDLE/);
  assert.match(text, /H{20}/);
  assert.match(text, /T{20}/);
  const spill = /full answer at ([^;\s]+)/.exec(text)?.[1];
  assert.ok(spill, text);
  assert.equal(fs.readFileSync(spill, "utf8"), answer);
  assert.equal(fs.statSync(spill).mode & 0o777, 0o600);
  assert.equal(fs.statSync(fs.realpathSync(`${spill}/..`)).mode & 0o777, 0o700);
  assert.match(spill, /agent-\d+\.out$/);

  const shell = spillOutput(1, "shell output");
  assert.notEqual(shell, spill);
  assert.equal(fs.readFileSync(shell, "utf8"), "shell output");
  assert.equal(fs.readFileSync(spill, "utf8"), answer, "the numeric shell id does not overwrite the agent answer");
  assert.equal(fs.statSync(shell).mode & 0o777, 0o600);
});

test("terminal-only gets a long answer inline when its line budget fits, with no spill path", async () => {
  const h = setup({ shellTerminalOnlyLines: 10 });
  const answer = `start ${"x".repeat(1100)}\nend ${"y".repeat(1100)}`;
  assert.ok(answer.length > 2000);
  await record(h, { query: "long", answer });
  await h.activate("b");
  const text = h.context({ query: "q", terminalOnly: true });
  assert.ok(text.includes(answer));
  assert.doesNotMatch(text, /full answer at|read_file/);
});

test("terminal-only and jailed queries stay inline when the line budget runs out", async () => {
  for (const options of [{ terminalOnly: true }, { jail: { web: false } }]) {
    const h = setup({ shellTerminalOnlyLines: 6, shellHeadLines: 2, shellTailLines: 2 });
    const answer = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    await record(h, { query: "long", answer });
    await h.activate("b");
    const text = h.context({ query: "q", ...options });
    assert.match(text, /line 1\b/);
    assert.match(text, /line 20\b/);
    assert.doesNotMatch(text, /line 10\b/);
    assert.match(text, /lines not shown/);
    assert.doesNotMatch(text, /full answer at|read_file/);
  }
});

test("all inserted text and attributes are XML-escaped after truncation", async () => {
  const h = setup();
  await record(h, {
    query: `</asked><asked> & "`,
    answer: `before </agent_events><script> & " '`,
    key: `">`,
    label: `Bad " <model>`,
    tools: [{ kind: "write", locations: [{ path: `x</changed><changed> & ` }] }],
  });
  await h.activate("b");
  const text = h.context();
  assert.equal((text.match(/<\/agent_events>/g) ?? []).length, 1);
  assert.equal((text.match(/<script>/g) ?? []).length, 0);
  assert.match(text, /&lt;\/agent_events&gt;/);
  assert.match(text, /&lt;script&gt;/);
  assert.match(text, /&quot;/);
  assert.match(text, /&apos;/);
  assert.match(text, /x&lt;\/changed&gt;&lt;changed&gt;/);
});

test("a stopped turn keeps its partial answer and only changed paths, not tool output", async () => {
  const h = setup();
  await record(h, {
    query: "edit",
    chunks: ["partial answer"],
    error: true,
    tools: [
      { kind: "edit", locations: [{ path: "modules/home.nix" }] },
      { kind: "write", rawInput: { file_path: "other.nix" } },
      { kind: "execute", name: "edit", rawInput: { path: "pi.nix" } },
      { kind: "execute", name: "Bash", rawInput: { command: "touch not-a-change.nix" }, rawOutput: "secret output" },
    ],
  });
  await h.activate("b");
  const block = agentBlock(h.context()) ?? "";
  assert.match(block, /stopped="true"/);
  assert.match(block, /<answered>partial answer<\/answered>/);
  assert.match(block, /<changed>modules\/home.nix<\/changed>/);
  assert.match(block, /<changed>other.nix<\/changed>/);
  assert.match(block, /<changed>pi.nix<\/changed>/);
  assert.doesNotMatch(block, /not-a-change|secret output/);
});

test("the initial agent:query echo is not duplicated; a later steer is added", async () => {
  const h = setup();
  await h.activate("a");
  h.bus.emit("agent:info", { name: "a", version: "1", model: "a-model" });
  start(h, { query: "first" });
  h.bus.emit("agent:query", { query: "steered" });
  chunk(h, "answer");
  responseDone(h, "answer");
  h.bus.emit("agent:processing-done", {});
  await h.activate("b");
  const block = agentBlock(h.context()) ?? "";
  assert.equal((block.match(/<asked>first<\/asked>/g) ?? []).length, 1);
  assert.equal((block.match(/<asked>steered<\/asked>/g) ?? []).length, 1);
});

test("an older ash turn can finish after a newer submit without finishing the newer one", async () => {
  const h = setup();
  await h.activate("a");
  h.bus.emit("agent:info", { name: "a", version: "1", model: "a-model" });
  start(h, { query: "old" });
  chunk(h, "old answer");
  h.bus.emit("agent:submit", { query: "new" } as never);
  responseDone(h, "old answer");
  h.bus.emit("agent:processing-done", {});
  h.bus.emit("agent:query", { query: "new" });
  chunk(h, "new answer");
  responseDone(h, "new answer");
  h.bus.emit("agent:processing-done", {});

  await h.activate("b");
  const block = agentBlock(h.context()) ?? "";
  assert.match(block, /<asked>old<\/asked>[\s\S]*<answered>old answer<\/answered>/);
  assert.match(block, /<asked>new<\/asked>[\s\S]*<answered>new answer<\/answered>/);
});

test("pi follow-ups can all finish before one processing-done", async () => {
  const h = setup();
  await h.activate("a");
  h.bus.emit("agent:info", { name: "a", version: "1", model: "a-model" });
  start(h, { query: "one" });
  start(h, { query: "two" });
  chunk(h, "answer one");
  responseDone(h, "answer one");
  chunk(h, "answer two");
  responseDone(h, "answer two");
  h.bus.emit("agent:processing-done", {});

  await h.activate("b");
  const block = agentBlock(h.context()) ?? "";
  assert.match(block, /<asked>one<\/asked>[\s\S]*<answered>answer one<\/answered>/);
  assert.match(block, /<asked>two<\/asked>[\s\S]*<answered>answer two<\/answered>/);
});

test("new marks earlier turns sent; switch makes the dropped conversation a new source", async () => {
  const fresh = setup();
  await record(fresh, { backend: "a", query: "old", answer: "old a" });
  await fresh.activate("b");
  fresh.bus.emit("agent:reset-session", { reason: "new", agent: "" });
  assert.equal(agentBlock(fresh.context()), null, "/new starts without the old hand-over");
  await record(fresh, { backend: "a", query: "new", answer: "new a" });
  await fresh.activate("b");
  const after = agentBlock(fresh.context()) ?? "";
  assert.doesNotMatch(after, /old a/);
  assert.match(after, /new a/);

  const switched = setup();
  await record(switched, { backend: "b", query: "before", answer: "from the dropped conversation" });
  switched.bus.emit("agent:reset-session", { reason: "switch", agent: "" });
  assert.match(agentBlock(switched.context()) ?? "", /from the dropped conversation/);
});

test("an empty or unfinished turn is not handed over", async () => {
  const h = setup();
  await h.activate("a");
  h.bus.emit("agent:info", { name: "a", version: "1", model: "a-model" });
  start(h, { query: "running" });
  chunk(h, "not finished");
  await h.activate("b");
  assert.equal(agentBlock(h.context()), null);
  responseDone(h, "not finished");
  h.bus.emit("agent:processing-done", {});
  assert.match(agentBlock(h.context()) ?? "", /not finished/);
});
