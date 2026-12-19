/**
 * /side panels: the command, the panel per side, the second renderer on the
 * side's bus, the hold on main's output while a panel is visible, and the
 * release of a dropped side's panel. The real panel needs a TTY, so a fake
 * panel stands in; slash-commands is the real one, so /side registers and
 * dispatches as in the CLI.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_HOME = mkdtempSync(join(tmpdir(), "agent-sh-side-panels-test-"));
process.env.AGENT_SH_HOME = TEST_HOME;

const { EventBus } = await import("../../src/core/event-bus.js");
const { HandlerRegistry } = await import("../../src/utils/handler-registry.js");
const { DefaultCompositor } = await import("../../src/utils/compositor.js");
const { activateSidePanels } = await import("../../src/shell/side-panels.js");
const activateSlashCommands = (await import("../../src/extensions/slash-commands/index.js")).default;
type ExtensionContext = import("../../src/shell/host-types.js").ExtensionContext;
type QuestInfo = import("../../src/agent/quests.js").QuestInfo;
type PanelLike = import("../../src/shell/side-panels.js").PanelLike;

/** The panel API the module uses, with the FloatingPanel's handler-call
 *  behavior: open() calls no handler, show/hide/reset call theirs. */
class FakePanel implements PanelLike {
  readonly handlers = new HandlerRegistry();
  visible = false;
  title = "";
  footer = "";
  contentLines: string[] = [];
  partialLine = "";
  opens = 0;
  hides = 0;
  shows = 0;
  resets = 0;
  constructor(readonly prefix: string) {
    for (const name of ["submit", "hide", "reset", "show"]) {
      this.handlers.define(`${prefix}:${name}`, () => {});
    }
  }
  open(): void {
    this.opens++;
    this.visible = true;
    this.contentLines = [];
    this.partialLine = "";
    this.title = "";
    this.footer = "";
  }
  hide(): void {
    if (!this.visible) return;
    this.hides++;
    this.visible = false;
    this.handlers.call(`${this.prefix}:hide`);
  }
  show(): void {
    if (this.visible) return;
    this.shows++;
    this.visible = true;
    this.handlers.call(`${this.prefix}:show`);
  }
  reset(): void {
    this.resets++;
    this.visible = false;
    this.contentLines = [];
    this.partialLine = "";
    this.title = "";
    this.footer = "";
    this.handlers.call(`${this.prefix}:reset`);
  }
  setTitle(title: string): void { this.title = title; }
  setFooter(footer: string): void { this.footer = footer; }
  appendLine(line: string): void {
    if (this.partialLine) { this.contentLines.push(this.partialLine); this.partialLine = ""; }
    this.contentLines.push(line);
  }
  appendText(text: string): void {
    for (const ch of text) {
      if (ch === "\n") { this.contentLines.push(this.partialLine); this.partialLine = ""; }
      else this.partialLine += ch;
    }
  }
  updateLastLine(fn: (line: string) => string): void {
    if (this.contentLines.length > 0) {
      this.contentLines[this.contentLines.length - 1] = fn(this.contentLines[this.contentLines.length - 1]!);
    }
  }
  popLastLine(): void {
    if (this.partialLine) this.partialLine = "";
    else this.contentLines.pop();
  }
  computeGeometry(): { contentW: number; contentH: number } { return { contentW: 60, contentH: 20 }; }
  /** Everything drawn into the panel, as plain text. */
  text(): string {
    return [...this.contentLines, ...(this.partialLine ? [this.partialLine] : [])].join("\n");
  }
  /** Enter in the panel's input, as the panel's own key handling would run it. */
  submit(query: string): void { this.handlers.call(`${this.prefix}:submit`, query); }
}

function qi(partial: Partial<QuestInfo> & { id: string }): QuestInfo {
  return { parentId: null, forkPromptId: null, prompts: [], active: false, ...partial };
}

interface Harness {
  bus: InstanceType<typeof EventBus>;
  written: string[];
  compositor: InstanceType<typeof DefaultCompositor>;
  panels: FakePanel[];
  sides: ReturnType<typeof activateSidePanels>;
  started: Array<{ text: string; requestId?: string }>;
  asked: Array<{ id: string; text: string }>;
  cancelled: string[];
  errors: string[];
  state: { quests: QuestInfo[] };
  /** Call a handler the side panels defined (side:reopen-last, …). */
  call: (name: string, ...args: unknown[]) => unknown;
}

function harness(quests: QuestInfo[] = [qi({ id: "main", active: true })]): Harness {
  const bus = new EventBus();
  const registry = new HandlerRegistry();
  const written: string[] = [];
  const mainSurface = {
    write: (s: string) => { written.push(s); },
    writeLine: (l: string) => { written.push(`${l}\n`); },
    columns: 80,
    rows: 24,
    onResize: () => () => {},
  };
  const compositor = new DefaultCompositor(bus);
  for (const stream of ["agent", "query", "status"]) compositor.setDefault(stream, mainSurface);
  const ctx = {
    bus,
    instanceId: "test",
    quit: () => {},
    define: (name: string, fn: (...a: unknown[]) => unknown) => { registry.define(name, fn); },
    advise: (name: string, wrapper: (next: (...a: unknown[]) => unknown, ...a: unknown[]) => unknown) =>
      registry.advise(name, wrapper),
    call: (name: string, ...args: unknown[]) => registry.call(name, ...args),
    list: () => registry.list(),
    hasBase: (name: string) => registry.hasBase(name),
    onDispose: () => {},
    getExtensionSettings: <T extends Record<string, unknown>>(_ns: string, defaults: T): T => defaults,
    getStoragePath: (ns: string) => ns,
    shell: { compositor },
  } as unknown as ExtensionContext;
  activateSlashCommands(ctx);
  const panels: FakePanel[] = [];
  const sides = activateSidePanels(ctx, {
    createPanel: (prefix) => {
      const panel = new FakePanel(prefix);
      panels.push(panel);
      return panel;
    },
  });
  const state = { quests };
  // The mode-aware hook the input handler defines in the CLI.
  registry.define("input:side-quests", () => (state.quests.length > 0 ? state.quests : undefined));
  // A fake ash: answers agent:get-quests and records the side events.
  bus.onPipe("agent:get-quests", (acc) => ({ ...acc, quests: state.quests }));
  const started: Array<{ text: string; requestId?: string }> = [];
  const asked: Array<{ id: string; text: string }> = [];
  const cancelled: string[] = [];
  const errors: string[] = [];
  bus.on("agent:side-start", ({ text, requestId }) => started.push({ text, requestId }));
  bus.on("agent:side-ask", (e) => asked.push(e));
  bus.on("agent:side-cancel", ({ id }) => cancelled.push(id));
  bus.on("ui:error", ({ message }) => errors.push(message));
  return {
    bus, written, compositor, panels, sides, started, asked, cancelled, errors, state,
    call: (name, ...args) => registry.call(name, ...args),
  };
}

/** Start a side through the command and hand over its child bus, as ash does:
 *  side-started carries the question as text and echoes the start's
 *  requestId. */
function startSide(h: Harness, id: string, question: string): InstanceType<typeof EventBus> {
  h.bus.emit("command:execute", { name: "/side", args: question });
  const requestId = h.started.at(-1)!.requestId;
  const sideBus = new EventBus();
  h.bus.emit("agent:side-started", { id, bus: sideBus, text: question, ...(requestId ? { requestId } : {}) });
  return sideBus;
}

/** One answer on the side's bus, as the child host's loop emits it. */
function sideAnswer(sideBus: InstanceType<typeof EventBus>, question: string, answer: string): void {
  sideBus.emit("agent:query", { query: question });
  sideBus.emit("agent:processing-start", {});
  sideBus.emitTransform("agent:response-chunk", { blocks: [{ type: "text", text: `${answer}\n` }] });
  sideBus.emitTransform("agent:response-done", { response: answer });
  sideBus.emit("agent:processing-done", {});
}

test("/side <question> emits agent:side-start", () => {
  const h = harness();
  h.bus.emit("command:execute", { name: "/side", args: "why is the bus synchronous?" });
  assert.deepEqual(h.started.map((s) => s.text), ["why is the bus synchronous?"]);
  assert.ok(h.started[0]!.requestId, "the start carries its own requestId");
  assert.deepEqual(h.errors, []);
});

test("/side on a backend without quests gives an error and starts nothing", () => {
  const h = harness([]);
  h.bus.emit("command:execute", { name: "/side", args: "a question" });
  assert.deepEqual(h.started, []);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!, /needs ash/);
  assert.equal(h.panels.length, 0, "no panel opens");
});

test("agent:side-started opens a panel titled with the question, and the second renderer draws the answer", () => {
  const h = harness();
  // The side's quest has no prompts yet: ash emits side-started before the
  // question is added, so the title and the question line come from the
  // event's text, not from agent:get-quests.
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", running: true }),
  ];
  const sideBus = startSide(h, "s1", "side question");
  assert.equal(h.panels.length, 1);
  const panel = h.panels[0]!;
  assert.equal(panel.visible, true, "the panel opens on side-started");
  assert.equal(panel.title, "side: side question");
  assert.match(panel.text(), /❯ side question/, "the question is in the transcript");

  sideAnswer(sideBus, "side question", "the bus is synchronous");
  assert.match(panel.text(), /the bus is synchronous/, "the side's answer is drawn in the panel");
});

test("panel Enter sends agent:side-ask; while the side answers it says so instead of sending", () => {
  const h = harness();
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }], running: true }),
  ];
  startSide(h, "s1", "side question");
  const panel = h.panels[0]!;

  panel.submit("follow up");
  assert.deepEqual(h.asked, [], "nothing is sent while the side answers");
  assert.match(panel.text(), /still answering/);

  // The answer ends; the next Enter goes to the side.
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }] }),
  ];
  h.bus.emit("agent:side-done", { id: "s1" });
  assert.match(panel.text(), /done/, "the panel says the answer is done");
  panel.submit("follow up");
  assert.deepEqual(h.asked, [{ id: "s1", text: "follow up" }]);
  assert.match(panel.text(), /❯ follow up/, "the follow-up is in the transcript");
});

test("agent:side-done with an error shows the error in the panel", () => {
  const h = harness();
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }], running: true }),
  ];
  startSide(h, "s1", "side question");
  const panel = h.panels[0]!;
  h.bus.emit("agent:side-done", { id: "s1", error: "cancelled" });
  assert.match(panel.text(), /error: cancelled/);
});

test("Esc hides the panel and the side keeps its content; the tree handle reopens it", () => {
  const h = harness();
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }], running: true }),
  ];
  const sideBus = startSide(h, "s1", "side question");
  const panel = h.panels[0]!;
  sideAnswer(sideBus, "side question", "the bus is synchronous");

  panel.hide(); // what the panel itself does on Esc
  assert.equal(panel.visible, false);
  assert.match(panel.text(), /the bus is synchronous/, "the content is kept while hidden");

  const handle = h.sides.panelFor("s1")!;
  assert.equal(handle.questId, "s1");
  handle.show();
  assert.equal(panel.visible, true, "the tree reopens the panel with its content");
  assert.match(panel.text(), /the bus is synchronous/);
});

test("side:reopen-last opens the side panel shown last again, and nothing when there is none", () => {
  const h = harness();
  assert.equal(h.call("side:reopen-last"), false, "no side panel yet");
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }], running: true }),
  ];
  const sideBus = startSide(h, "s1", "side question");
  sideAnswer(sideBus, "side question", "the bus is synchronous");
  const panel = h.panels[0]!;
  assert.equal(h.call("side:reopen-last"), false, "already visible");
  panel.hide();
  assert.equal(h.call("side:reopen-last"), true);
  assert.equal(panel.visible, true, "the last side panel is back, with its content");
  assert.match(panel.text(), /the bus is synchronous/);
});

test("Ctrl-C while the side answers emits agent:side-cancel, in every encoding", () => {
  const h = harness();
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }], running: true }),
  ];
  startSide(h, "s1", "side question");

  for (const data of ["\x03", "\x1b[99;5u", "\x1b[27;5;99~"]) {
    const r = h.bus.emitPipe("input:intercept", { data, consumed: false });
    assert.equal(r.consumed, true, `${JSON.stringify(data)} is consumed`);
  }
  assert.deepEqual(h.cancelled, ["s1", "s1", "s1"]);

  // Not running: Ctrl-C is left to the panel and main as usual.
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }] }),
  ];
  const r = h.bus.emitPipe("input:intercept", { data: "\x03", consumed: false });
  assert.equal(r.consumed, false);
  assert.deepEqual(h.cancelled, ["s1", "s1", "s1"]);
});

test("main's output is held while the panel is visible and replayed when it closes", () => {
  const h = harness();
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }], running: true }),
  ];
  startSide(h, "s1", "side question");
  const panel = h.panels[0]!;

  h.written.length = 0;
  h.compositor.surface("agent").write("main's answer, streamed\n");
  h.compositor.surface("status").write("an info line\n");
  assert.deepEqual(h.written, [], "nothing reaches main's screen while the panel is visible");

  panel.hide();
  const replayed = h.written.join("");
  assert.match(replayed, /main's answer, streamed/, "the held output appears on close");
  assert.match(replayed, /an info line/);

  // And after the close, output flows again.
  h.written.length = 0;
  h.compositor.surface("agent").write("after the panel\n");
  assert.match(h.written.join(""), /after the panel/);
});

test("a bare /side opens a panel with an empty input; the question typed there starts the side", async () => {
  const h = harness();
  h.bus.emit("command:execute", { name: "/side", args: "" });
  assert.deepEqual(h.started, [], "nothing is started before the question is typed");
  await new Promise((r) => setImmediate(r)); // the panel opens on a microtask
  assert.equal(h.panels.length, 1);
  const panel = h.panels[0]!;
  assert.equal(panel.visible, true);
  assert.equal(panel.title, "side");

  panel.submit("typed in the panel");
  assert.deepEqual(h.started.map((s) => s.text), ["typed in the panel"]);
  const requestId = h.started[0]!.requestId!;
  assert.ok(requestId, "the panel's start carries its own requestId");
  assert.equal(panel.title, "side: typed in the panel");

  // side-started binds to this panel by the start's requestId, not a new one.
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "typed in the panel" }], running: true }),
  ];
  const sideBus = new EventBus();
  h.bus.emit("agent:side-started", { id: "s1", bus: sideBus, text: "typed in the panel", requestId });
  assert.equal(h.panels.length, 1, "the waiting panel is bound, no second panel opens");
  assert.equal(h.sides.panelFor("s1") !== undefined, true);
  sideAnswer(sideBus, "typed in the panel", "an answer");
  assert.match(panel.text(), /an answer/);
});

test("a dropped side's panel is closed and released by the sweep", () => {
  const h = harness();
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }], running: true }),
  ];
  startSide(h, "s1", "side question");
  const panel = h.panels[0]!;
  assert.equal(h.sides.panelFor("s1") !== undefined, true);

  // Going back dropped the side from the tree.
  h.state.quests = [qi({ id: "main", active: true })];
  h.sides.sweep();
  assert.equal(panel.visible, false, "the panel is closed");
  assert.equal(panel.resets, 1, "and reset");
  assert.equal(h.sides.panelFor("s1"), undefined, "and released");
});

test("the tree handle drops a finished side's panel when switching into it", () => {
  const h = harness();
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "side question" }] }),
  ];
  startSide(h, "s1", "side question");
  const panel = h.panels[0]!;
  const handle = h.sides.panelFor("s1")!;
  assert.equal(handle.isRunning(), false);
  handle.drop();
  assert.equal(panel.visible, false);
  assert.equal(h.sides.panelFor("s1"), undefined);
});

test("a bare-/side panel dismissed before its question is asked is dropped, not kept", async () => {
  const h = harness();
  h.bus.emit("command:execute", { name: "/side", args: "" });
  await new Promise((r) => setImmediate(r));
  const panel = h.panels[0]!;
  panel.hide();
  assert.equal(panel.resets, 1, "dropped, so hidden panels do not accumulate");
});

test("a panel dismissed while its side starts stays hidden when side-started arrives", async () => {
  const h = harness();
  h.bus.emit("command:execute", { name: "/side", args: "" });
  await new Promise((r) => setImmediate(r));
  const panel = h.panels[0]!;
  panel.submit("typed question");
  const requestId = h.started[0]!.requestId!;
  panel.hide(); // dismissed while the side's host is being created
  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main", prompts: [{ id: "p1", text: "typed question" }], running: true }),
  ];
  const sideBus = new EventBus();
  h.bus.emit("agent:side-started", { id: "s1", bus: sideBus, text: "typed question", requestId });
  assert.equal(panel.visible, false, "the dismissed panel is not yanked back open");
  assert.equal(h.sides.panelFor("s1") !== undefined, true, "but it is bound — the tree reopens it");
  sideAnswer(sideBus, "typed question", "an answer");
  assert.match(panel.text(), /an answer/, "the answer is kept in the hidden panel");
});

test("two starts with the same question bind to their own panels, by requestId", () => {
  const h = harness();
  h.bus.emit("command:execute", { name: "/side", args: "same question" });
  h.bus.emit("command:execute", { name: "/side", args: "same question" });
  assert.deepEqual(h.started.map((s) => s.text), ["same question", "same question"]);
  const [r1, r2] = h.started.map((s) => s.requestId!);
  assert.ok(r1 && r2 && r1 !== r2, "each start has its own requestId");
  assert.equal(h.panels.length, 2, "a panel record per start");
  assert.equal(h.panels[0]!.visible, false, "not opened while the start is in flight");
  assert.equal(h.panels[1]!.visible, false);

  h.state.quests = [
    qi({ id: "main", active: true }),
    qi({ id: "s1", parentId: "main" }),
    qi({ id: "s2", parentId: "main" }),
  ];
  // The second start's side-started arrives first: binding follows the
  // requestId, not the question text or the arrival order.
  const bus2 = new EventBus();
  h.bus.emit("agent:side-started", { id: "s2", bus: bus2, text: "same question", requestId: r2 });
  assert.equal(h.panels.length, 2, "no extra panel opens");
  assert.equal(h.panels[1]!.visible, true, "the second start's own panel opens");
  assert.equal(h.panels[0]!.visible, false);
  const bus1 = new EventBus();
  h.bus.emit("agent:side-started", { id: "s1", bus: bus1, text: "same question", requestId: r1 });
  assert.equal(h.panels[0]!.visible, true, "the first start's own panel opens");
  assert.equal(h.panels[1]!.visible, false, "the second panel hides behind it, kept");

  // Each panel shows its own side's answer, titled with the question.
  assert.equal(h.panels[0]!.title, "side: same question");
  assert.equal(h.panels[1]!.title, "side: same question");
  sideAnswer(bus2, "same question", "answer two");
  sideAnswer(bus1, "same question", "answer one");
  assert.match(h.panels[0]!.text(), /answer one/);
  assert.doesNotMatch(h.panels[0]!.text(), /answer two/);
  assert.match(h.panels[1]!.text(), /answer two/);
  assert.doesNotMatch(h.panels[1]!.text(), /answer one/);
  assert.equal(h.sides.panelFor("s1") !== undefined, true);
  assert.equal(h.sides.panelFor("s2") !== undefined, true);
});

test("a failed start shows the error in its panel, which can be asked again or dismissed", async () => {
  const h = harness();
  h.bus.emit("command:execute", { name: "/side", args: "" });
  await new Promise((r) => setImmediate(r));
  const panel = h.panels[0]!;
  panel.submit("typed question");
  const r1 = h.started[0]!.requestId!;

  h.bus.emit("agent:side-start-failed", { requestId: r1, error: "Side quest failed: no child host" });
  assert.match(panel.text(), /error: Side quest failed: no child host/, "the error line is in the panel");
  assert.equal(panel.visible, true, "the panel stays open");
  assert.deepEqual(h.errors, [], "no ui:error — the panel shows it");

  // Asked again: the next Enter starts a new side with a fresh requestId.
  panel.submit("asked again");
  assert.deepEqual(h.started.map((s) => s.text), ["typed question", "asked again"]);
  const r2 = h.started[1]!.requestId!;
  assert.notEqual(r2, r1, "a fresh requestId for the new start");

  // Dismissed: with no start in flight, Esc drops the unbound panel.
  h.bus.emit("agent:side-start-failed", { requestId: r2, error: "Side quest failed: again" });
  assert.match(panel.text(), /error: Side quest failed: again/);
  panel.hide();
  assert.equal(panel.resets, 1, "dropped on dismiss");
});

test("a /side <question> start that fails opens its panel with the error", () => {
  const h = harness();
  h.bus.emit("command:execute", { name: "/side", args: "side question" });
  const requestId = h.started[0]!.requestId!;
  const panel = h.panels[0]!;
  assert.equal(panel.visible, false, "not opened while the start is in flight");

  h.bus.emit("agent:side-start-failed", { requestId, error: "Side quest failed: no child host" });
  assert.equal(panel.visible, true, "the panel opens to show the error");
  assert.equal(panel.title, "side: side question");
  assert.match(panel.text(), /❯ side question/, "the question is in the transcript");
  assert.match(panel.text(), /error: Side quest failed: no child host/);
  assert.deepEqual(h.errors, [], "no ui:error — the panel shows it");
});
