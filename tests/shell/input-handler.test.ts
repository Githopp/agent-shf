import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_HOME = mkdtempSync(join(tmpdir(), "agent-sh-input-handler-test-"));
process.env.AGENT_SH_HOME = TEST_HOME;

const { InputHandler } = await import("../../src/shell/input-handler.js");
const { TuiInputView } = await import("../../src/shell/tui-input-view.js");
const { EventBus } = await import("../../src/core/event-bus.js");
const { stripAnsi, visibleLen } = await import("../../src/utils/ansi.js");
type InputModeConfig = import("../../src/shell/host-types.js").InputModeConfig;
type QuestInfo = import("../../src/agent/quests.js").QuestInfo;
type ConversationInfo = import("../../src/agent/conversation-store.js").ConversationInfo;
const HISTORY_FILE = join(TEST_HOME, "input-history");

interface Harness {
  handler: InstanceType<typeof InputHandler>;
  bus: InstanceType<typeof EventBus>;
  submitted: string[];
  commands: { name: string; args: string }[];
  ptyWrites: string[];
  /** Everything the prompt view wrote to the terminal. */
  screen: string[];
  /** Run one of the handlers the InputHandler defined (as the shell does). */
  call: (name: string, ...args: unknown[]) => unknown;
}

function makeHarness(opts: {
  aliases?: string[];
  mode?: Partial<InputModeConfig>;
  agentActive?: () => boolean;
  escapeIsPrefix?: boolean;
  /** Handlers defined before the InputHandler is constructed (e.g. side:panel-for). */
  define?: Record<string, (...a: unknown[]) => unknown>;
} = {}): Harness {
  const bus = new EventBus();
  const handlerMap = new Map<string, (...a: unknown[]) => unknown>();
  for (const [name, fn] of Object.entries(opts.define ?? {})) handlerMap.set(name, fn);
  const ptyWrites: string[] = [];
  const screen: string[] = [];
  const surface = {
    write: (s: string) => { screen.push(s); },
    writeLine: () => {},
    columns: 80,
    rows: 24,
    onResize: () => () => {},
  };
  const handler = new InputHandler({
    ctx: {
      isForegroundBusy: () => false,
      getCwd: () => "/tmp",
      isAgentActive: opts.agentActive ?? (() => false),
      writeToPty: (data: string) => { ptyWrites.push(data); },
      onCommandEntered: () => {},
      redrawPrompt: () => {},
      freshPrompt: () => {},
      ...(opts.escapeIsPrefix === undefined ? {} : { escapeIsPrefix: () => opts.escapeIsPrefix! }),
    },
    bus,
    handlers: {
      define: (name, fn) => { handlerMap.set(name, fn); },
      call: (name, ...a) => handlerMap.get(name)?.(...a),
    },
    onShowAgentInfo: () => ({ info: "" }),
    view: new TuiInputView(surface),
  });

  const submitted: string[] = [];
  const commands: { name: string; args: string }[] = [];
  bus.on("agent:submit", (e) => submitted.push(e.query));
  bus.on("command:execute", (e) => commands.push(e));
  bus.emit("input-mode:register", {
    id: "agent",
    trigger: ">",
    ...(opts.aliases ? { aliases: opts.aliases } : {}),
    label: "agent",
    promptIcon: "❯",
    indicator: "●",
    onSubmit(query, b) { b.emit("agent:submit", { query }); },
    returnToSelf: true,
    ...opts.mode,
  });
  const call = (name: string, ...a: unknown[]) => handlerMap.get(name)?.(...a);
  return { handler, bus, submitted, commands, ptyWrites, screen, call };
}

test.afterEach(() => {
  try { rmSync(HISTORY_FILE); } catch { /* noop */ }
});

test("multi-line bracketed paste submits resolved content", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~line one\nline two\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["line one\nline two"]);
});

test("bracketed paste with \\r separators (xterm convention) keeps line breaks", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~line one\rline two\rline three\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["line one\nline two\nline three"]);
});

test("bracketed paste with \\r\\n separators keeps line breaks", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~line one\r\nline two\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["line one\nline two"]);
});

test("\\r\\n pair split across stdin chunks collapses to one newline", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~line one\r");
  h.handler.handleInput("\nline two\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["line one\nline two"]);
});

test("multi-line paste starting with / goes to the agent, not command dispatch", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~/usr/bin/env node\nsecond line\x1b[201~");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.submitted, ["/usr/bin/env node\nsecond line"]);
});

test("single-line slash query still dispatches as a command", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  for (const ch of "/model gpt-test") h.handler.handleInput(ch);
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/model", args: "gpt-test" }]);
  assert.deepEqual(h.submitted, []);
});

test("multi-line history entries survive save/load round-trip", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~with \\backslash\nand second line\x1b[201~");
  h.handler.handleInput("\r");

  const onDisk = readFileSync(HISTORY_FILE, "utf-8");
  assert.equal(onDisk, "with \\\\backslash\\nand second line\n");

  const h2 = makeHarness();
  h2.handler.handleInput(">");
  h2.handler.handleInput("\x1b[A"); // arrow-up: recall most recent entry
  h2.handler.handleInput("\r");
  assert.deepEqual(h2.submitted, ["with \\backslash\nand second line"]);
});

test("legacy unescaped history lines load as-is", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  for (const ch of "plain old entry") h.handler.handleInput(ch);
  h.handler.handleInput("\r");
  assert.equal(readFileSync(HISTORY_FILE, "utf-8"), "plain old entry\n");

  const h2 = makeHarness();
  h2.handler.handleInput(">");
  h2.handler.handleInput("\x1b[A");
  h2.handler.handleInput("\r");
  assert.deepEqual(h2.submitted, ["plain old entry"]);
});

test("entering an agent mode erases the mirrored trigger from the shell line", () => {
  // The raw path mirrors every keystroke to the pty, so '>' lands in the
  // shell's command line before mode detection. Without an erase, a later
  // newline makes fish execute it (phantom commands: bare '>' = parse
  // error, '#' = silent comment, "'x'" = builtin test with exit 1).
  const h = makeHarness();
  h.handler.handleInput(">");
  assert.ok(h.ptyWrites.includes("\x15"), "Ctrl-U must be sent to clear the shell's line");
});

test("a full agent-mode exchange leaves no unexecuted text in the pty", () => {
  // Whatever bytes reach the pty during a mode session, the LAST one must be
  // a submit (CR) or a line erase (Ctrl-U): an unterminated token like a
  // bare quote would otherwise sit on fish's line and run as garbage when
  // the next real command's Enter arrives.
  const h = makeHarness();
  h.handler.handleInput(">");            // enter mode (mirrored '>' must be erased)
  for (const ch of "hello") h.handler.handleInput(ch);
  h.handler.handleInput("\r");           // submit to the agent, not the shell
  assert.deepEqual(h.submitted, ["hello"]);
  const last = h.ptyWrites.at(-1);
  assert.ok(last === "\r" || last === "\n" || last === "\x15",
    `last pty write must terminate or clear the shell line, got ${JSON.stringify(last)}`);
});

test("in a mode with a selector, ↑/↓ cycle it and Ctrl-P/Ctrl-N browse history", () => {
  const h = makeHarness();
  const picks = ["opus", "qwen", "deepseek"];
  let index = 0;
  const arrows: number[] = [];
  h.bus.emit("input-mode:register", {
    id: "sel",
    trigger: "?",
    label: "sel",
    promptIcon: "?",
    indicator: "●",
    onSubmit(query, b) { b.emit("agent:submit", { query: `${picks[index]}:${query}` }); },
    returnToSelf: false,
    onArrow(delta) { arrows.push(delta); index = (index + delta + picks.length) % picks.length; return true; },
    promptInfo: () => picks[index],
  });

  // Seed history through a normal submit.
  h.handler.handleInput("?");
  for (const ch of "earlier") h.handler.handleInput(ch);
  h.handler.handleInput("\r");

  h.handler.handleInput("?");
  h.handler.handleInput("\x1b[B"); // ↓ → qwen
  h.handler.handleInput("\x1b[B"); // ↓ → deepseek
  h.handler.handleInput("\x1b[A"); // ↑ → qwen
  assert.deepEqual(arrows, [1, 1, -1]);
  h.handler.handleInput("\x10");   // Ctrl-P → "earlier" from history
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["opus:earlier", "qwen:earlier"]);
});

test("a mode without a selector keeps ↑ for history", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  for (const ch of "first") h.handler.handleInput(ch);
  h.handler.handleInput("\r");
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[A");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["first", "first"]);
});

test("the prompt shows the mode's promptInfo in place of the backend info", () => {
  const writes: string[] = [];
  const bus = new EventBus();
  const handler = new InputHandler({
    ctx: {
      isForegroundBusy: () => false, getCwd: () => "/tmp", isAgentActive: () => false,
      writeToPty: () => {}, onCommandEntered: () => {}, redrawPrompt: () => {}, freshPrompt: () => {},
    },
    bus,
    handlers: { define: () => {}, call: () => undefined },
    onShowAgentInfo: () => ({ info: "ash (m1)" }),
    view: new TuiInputView({ write: (d: string) => { writes.push(d); }, writeLine: () => {}, columns: 80, rows: 24, onResize: () => () => {} }),
  });
  bus.emit("input-mode:register", {
    id: "sel", trigger: "?", label: "sel", promptIcon: "?", indicator: "●",
    onSubmit() {}, returnToSelf: false, promptInfo: () => "claude opus ↕",
  });
  handler.handleInput("?");
  const drawn = writes.join("");
  assert.match(drawn, /claude opus ↕/);
  assert.doesNotMatch(drawn, /ash \(m1\)/);
});

test("the prompt shows the key a mode was opened with, in that key's colour: an alias shows its own sign", () => {
  const keys: Array<string | undefined> = [];
  const h = makeHarness({
    aliases: ["#"],
    mode: { picker(key) { keys.push(key); return { cycle: () => false, cancel() {}, card: () => [`card for ${key}`] }; } },
  });
  h.handler.handleInput("#");
  const alias = h.screen.join("");
  assert.match(alias, /\x1b\[35m\x1b\[1m# /, "the # typed, in #'s magenta");
  assert.doesNotMatch(alias, /❯/);
  h.screen.length = 0;
  h.handler.handleInput("w");
  assert.match(h.screen.join(""), /\x1b\[35mw/, "what you type wears the key's colour too");
  h.handler.handleInput("\x7f");
  // ← then Enter: the card is asked for with that key too.
  h.screen.length = 0;
  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\r");
  assert.deepEqual(keys, ["#"]);
  assert.ok(h.screen.join("").includes("card for #"));

  // Left with Ctrl-C, opened by the trigger: the mode's icon, in >'s cyan.
  h.handler.handleInput("\x03");
  h.screen.length = 0;
  h.handler.handleInput(">");
  const own = h.screen.join("");
  assert.match(own, /\x1b\[36m\x1b\[1m❯ /);
  assert.doesNotMatch(own, /\x1b\[35m/);
});

test("a query announces the mode and its sign (input-mode:query); the mode comes back with the key it was opened with", () => {
  const queries: Array<{ id: string; promptIcon: string; color: string }> = [];
  const h = makeHarness({ aliases: ["#"], mode: { shellEscape: true } });
  h.bus.on("input-mode:query", (e) => queries.push(e));
  h.handler.handleInput("#");
  h.handler.handleInput("hi");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hi"]);
  assert.deepEqual(queries, [{ id: "agent", promptIcon: "#", color: "\x1b[35m" }]);

  // The turn ends: the mode opens again by itself, with the same sign.
  h.screen.length = 0;
  assert.equal(h.handler.handleProcessingDone(), true);
  assert.match(h.screen.join(""), /\x1b\[35m\x1b\[1m# /);

  // Opened by the trigger from now on: its icon, and that is what the next query says.
  h.handler.handleInput("\x03");
  h.handler.handleInput(">");
  h.handler.handleInput("again");
  h.handler.handleInput("\r");
  assert.deepEqual(queries[1], { id: "agent", promptIcon: "❯", color: "\x1b[36m" });
  h.handler.handleProcessingDone();

  // A /command or a !command is not a query of the mode.
  queries.length = 0;
  h.handler.handleInput("/help");
  h.handler.handleInput("\r");
  h.handler.handleInput("!ls");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands.map((c) => c.name), ["/help"]);
  assert.deepEqual(h.ptyWrites, ["\x15", "\x15", "\x15", "\x15", "\x15", "ls\r"], "the !command went to the shell, without the !");
  assert.deepEqual(queries, []);
});

test("a mode that leaves after the answer does not open again; one that stays does", () => {
  /** Ask "hi" in a mode built with `leaveAfterAnswer`, and report whether
   *  the mode re-opened when the turn ended. */
  const ask = (leaveAfterAnswer: () => boolean): { reopened: boolean; submitted: string[] } => {
    const h = makeHarness({ mode: { returnToSelf: true, leaveAfterAnswer } });
    h.handler.handleInput(">");
    for (const ch of "hi") h.handler.handleInput(ch);
    h.handler.handleInput("\r");
    const reopened = h.handler.handleProcessingDone();
    return { reopened, submitted: h.submitted };
  };

  // Terminal-only modes answer and hand you back to the shell.
  const leaving = ask(() => true);
  assert.deepEqual(leaving.submitted, ["hi"], "the query still went to the agent");
  assert.equal(leaving.reopened, false);

  const staying = ask(() => false);
  assert.deepEqual(staying.submitted, ["hi"]);
  assert.equal(staying.reopened, true, "the mode is asked again");
});

/** A /pick command whose argument has three choices, "b" being current. */
function withPickChoices(h: Harness): void {
  h.bus.onPipe("autocomplete:request", (p) => {
    if (p.command !== "/pick") return p;
    const partial = p.commandArgs ?? "";
    const items = ["a", "b", "c"]
      .filter((v) => v.includes(partial))
      .map((v) => ({ name: `/pick ${v}`, description: "", active: v === "b" }));
    return { ...p, items: [...p.items, ...items] };
  });
}

test("a bare command with choices opens them as a menu on the current one; enter runs the pick", () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/pick");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [], "the menu opens instead of running");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/pick", args: "b" }]);
});

test("arrows move through the command menu", () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/pick");
  h.handler.handleInput("\r");
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/pick", args: "c" }]);
});

test("typing filters the command menu", () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/pick");
  h.handler.handleInput("\r");
  h.handler.handleInput("a");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/pick", args: "a" }]);
});

test("esc closes the command menu without running anything", async () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/pick");
  h.handler.handleInput("\r");
  h.handler.handleInput("\x1b");
  await new Promise((r) => setTimeout(r, 80)); // lone ESC resolves after the escape timeout
  assert.deepEqual(h.commands, []);
  // The menu's "/pick " is gone: typing starts a fresh query.
  h.handler.handleInput("hello");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hello"]);
});

test("a bare command without choices still runs at once", () => {
  const h = makeHarness();
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/help");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/help", args: "" }]);
});

/** A /set command with a menu: key → field → value, and a label to type
 *  (what slash-commands answers for a command with `menu`). With `section`,
 *  that word comes first, as `keys` does in /settings keys ? access. */
function withSetMenu(h: Harness, section?: string): void {
  h.bus.onPipe("autocomplete:request", (p) => {
    if (p.command !== "/set") return p;
    const args = p.commandArgs ?? "";
    const cut = args.lastIndexOf(" ");
    const all = cut === -1 ? [] : args.slice(0, cut).split(/\s+/).filter(Boolean);
    const partial = args.slice(cut + 1);
    if (section && all.length === 0) {
      return section.includes(partial)
        ? { ...p, items: [...p.items, { name: `/set ${section}`, description: "", menu: true }] }
        : p;
    }
    if (section && all[0] !== section) return p;
    const words = section ? all.slice(1) : all;
    const level: Array<{ value: string; edit?: boolean }> =
      words.length === 0 ? [{ value: "?" }, { value: "@" }]
      : words.length === 1 ? [{ value: "access" }, { value: "label", edit: true }]
      : words.length === 2 && words[1] === "access" ? [{ value: "rw" }, { value: "t" }]
      : [];
    const items = level.filter((o) => o.value.includes(partial)).map((o) => ({
      name: ["/set", ...all, o.value].join(" "), description: "", menu: true, ...(o.edit ? { edit: true } : {}),
    }));
    return { ...p, items: [...p.items, ...items] };
  });
}

test("a command menu opens its next level on Enter and runs once the words are complete", () => {
  const h = makeHarness();
  withSetMenu(h);
  h.handler.handleInput(">");
  type(h, "/set");
  h.handler.handleInput("\r");                 // menu: ? @
  h.handler.handleInput("\x1b[B");             // @ (a key, not a file to complete)
  h.handler.handleInput("\r");                 // menu: access label
  h.handler.handleInput("\r");                 // access → menu: rw t
  assert.deepEqual(h.commands, []);
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/set", args: "@ access t" }]);
  // The rows show just the word being chosen.
  const shown = h.screen.join("").replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, "");
  assert.match(shown, /\n {3}rw +\n/);
  assert.doesNotMatch(shown, /\/set @ access rw/);
});

test("typed by hand, a menu's words open its next level; complete words run", () => {
  const h = makeHarness();
  withSetMenu(h);
  h.handler.handleInput(">");
  type(h, "/set ? access");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [], "the values open as a menu");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/set", args: "? access rw" }]);
  h.handler.handleProcessingDone();
  type(h, "/set ? access t");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands.at(-1), { name: "/set", args: "? access t" });
});

test("an edit pick leaves the command in the input to type the rest", () => {
  const h = makeHarness();
  withSetMenu(h);
  h.handler.handleInput(">");
  type(h, "/set");
  h.handler.handleInput("\r");                 // menu: ? @
  h.handler.handleInput("\r");                 // ? → menu: access label
  h.handler.handleInput("\x1b[B");             // label
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, []);
  type(h, "why");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/set", args: "? label why" }]);
});

// ── Alternative triggers ─────────────────────────────────────────

/** > with aliases plus a second mode on "-" whose submits are tagged. */
function aliasHarness() {
  const h = makeHarness({ aliases: ["#", "+", ",", "'"] });
  h.bus.emit("input-mode:register", {
    id: "claude",
    trigger: "-",
    label: "claude",
    promptIcon: "-",
    indicator: "●",
    onSubmit(query, b) { b.emit("agent:submit", { query: `claude:${query}` }); },
    returnToSelf: false,
  });
  return h;
}

const type = (h: Harness, text: string) => { for (const ch of text) h.handler.handleInput(ch); };

test("each alias opens the same mode as its trigger", () => {
  for (const trigger of ["#", "+", ",", "'"]) {
    const h = aliasHarness();
    h.handler.handleInput(trigger);
    type(h, "hi");
    h.handler.handleInput("\r");
    assert.deepEqual(h.submitted, ["hi"], `trigger ${trigger}`);
  }
});

test("an alias that clashes with a taken trigger is reported, the rest still register", () => {
  const h = aliasHarness();
  const errors: string[] = [];
  h.bus.on("ui:error", ({ message }) => errors.push(message));
  h.bus.emit("input-mode:register", {
    id: "other", trigger: "?", aliases: ["-", "!"], label: "other", promptIcon: "?", indicator: "●",
    onSubmit(query, b) { b.emit("agent:submit", { query: `other:${query}` }); }, returnToSelf: false,
  });
  assert.match(errors[0]!, /alias "-" — already taken by "claude"/);
  h.handler.handleInput("!");
  type(h, "x");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["other:x"]);
});

test("input-mode:unregister frees the trigger and its aliases", () => {
  const h = aliasHarness();
  h.bus.emit("input-mode:unregister", { id: "agent" });
  h.handler.handleInput(">");
  h.handler.handleInput("#");
  assert.deepEqual(h.ptyWrites, [">", "#"], "no mode opened: the keys went to the shell");
  h.handler.handleInput("\x15");
  h.handler.handleInput("-");
  type(h, "x");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["claude:x"], "the other mode is untouched");
});

test("a command that registers its mode again returns to the new one; one that removes it, to the shell", () => {
  const h = makeHarness();
  h.bus.on("command:execute", ({ name }) => {
    h.bus.emit("input-mode:unregister", { id: "agent" });
    if (name !== "/again") return;
    h.bus.emit("input-mode:register", {
      id: "agent", trigger: ">", label: "agent", promptIcon: "❯", indicator: "○",
      onSubmit(query, b) { b.emit("agent:submit", { query: `new:${query}` }); }, returnToSelf: true,
    });
  });
  h.handler.handleInput(">");
  type(h, "/again");
  h.handler.handleInput("\r");
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["new:hi"]);
  h.handler.handleProcessingDone();
  type(h, "/gone");
  h.handler.handleInput("\r");
  const before = h.ptyWrites.length;
  h.handler.handleInput("x");
  assert.deepEqual(h.ptyWrites.slice(before), ["x"], "back at the shell: typing reaches it");
});

test("pasted text starting with a trigger goes to the shell, bracketed or not", () => {
  const h = aliasHarness();
  h.handler.handleInput("'/opt/my app/run' --fast");
  assert.equal(h.ptyWrites.join(""), "'/opt/my app/run' --fast");
  h.handler.handleInput("\x15");

  // A bracketed paste whose text arrives as its own one-character chunk.
  h.handler.handleInput("\x1b[200~");
  h.handler.handleInput('"');
  h.handler.handleInput('$EDITOR"\x1b[201~');
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, []);
  assert.ok(h.ptyWrites.includes('"'), "the pasted quote reached the shell");
});

test("an emoji reaches the shell in one piece, typed or pasted", () => {
  const h = aliasHarness();
  h.handler.handleInput("😀");
  assert.deepEqual(h.ptyWrites, ["😀"], "typed");
  h.handler.handleInput("\x7f");
  h.handler.handleInput("+");
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hi"], "one Backspace empties the line again");

  const k = aliasHarness();
  k.handler.handleInput("\x1b[200~a😀b\x1b[201~");
  assert.deepEqual(k.ptyWrites, ["\x1b[200~", "a", "😀", "b", "\x1b[201~"], "pasted");
});

test("a paste whose markers are split over two reads still ends", () => {
  const paste = "\x1b[200~+x\x1b[201~";
  for (let cut = 1; cut < paste.length; cut++) {
    const h = aliasHarness();
    h.handler.handleInput(paste.slice(0, cut));
    h.handler.handleInput(paste.slice(cut));
    assert.equal(h.ptyWrites.join(""), paste, `cut at ${cut}: the shell gets every byte`);
    h.handler.handleInput("\r");
    h.handler.handleInput("+");
    type(h, "hi");
    h.handler.handleInput("\r");
    assert.deepEqual(h.submitted, ["hi"], `cut at ${cut}: the trigger works again`);
  }
  // One byte at a time, as a slow connection may send it.
  const h = aliasHarness();
  for (const ch of "\x1b[200~x") h.handler.handleInput(ch);
  assert.equal(h.ptyWrites.join(""), "\x1b[200~x");
});

test("a cut-off sequence never takes the keys typed after it", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  // A terminal's colour reply without its end, then Enter and a trigger.
  const h = aliasHarness();
  h.handler.handleInput("\x1b]11;rgb:1e1e");
  t.mock.timers.tick(2000);
  h.handler.handleInput("\r");
  h.handler.handleInput("+");
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hi"]);

  // The same reply in two quick pieces is one reply, not text on the line.
  const k = aliasHarness();
  k.handler.handleInput("\x1b]11;rgb:1e1e");
  k.handler.handleInput("/1e1e/2e2e\x07");
  assert.equal(k.ptyWrites.join(""), "\x1b]11;rgb:1e1e/1e1e/2e2e\x07");
  k.handler.handleInput("+");
  type(k, "hi");
  k.handler.handleInput("\r");
  assert.deepEqual(k.submitted, ["hi"]);

  // Alt-] and Alt-[ are keys: what follows is typed text.
  for (const key of ["\x1b]", "\x1b["]) {
    const a = aliasHarness();
    a.handler.handleInput(key);
    a.handler.handleInput("a");
    assert.deepEqual(a.ptyWrites, [key, "a"]);
  }
});

test("after ↑ recalls a shell command, typing a trigger character edits that line", () => {
  const h = aliasHarness();
  h.handler.handleInput("\x1b[A");   // bash recalls "echo 1" — agent-sh never sees it
  h.handler.handleInput("+");
  type(h, "1");
  assert.deepEqual(h.ptyWrites, ["\x1b[A", "+", "1"]);

  h.handler.handleInput("\r");      // runs it; the next prompt is empty again
  h.handler.handleInput("+");
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hi"]);

  for (const key of ["\x10", "\x12", "\x1b.", "\x19"]) {   // Ctrl-P, Ctrl-R, Alt-., Ctrl-Y
    const k = aliasHarness();
    k.handler.handleInput(key);
    k.handler.handleInput("-");
    assert.ok(k.ptyWrites.includes("-"), `after ${JSON.stringify(key)} the trigger is typed text`);
    k.handler.handleInput("\x15");    // Ctrl-U empties the line: triggers work again
    k.handler.handleInput("-");
    type(k, "q");
    k.handler.handleInput("\r");
    assert.deepEqual(k.submitted, ["claude:q"]);
  }

  // ←/→, focus reports and cursor keys leave an empty line empty.
  const m = aliasHarness();
  for (const key of ["\x1b[D", "\x1b[I", "\x01", "\x05"]) m.handler.handleInput(key);
  m.handler.handleInput("#");
  type(m, "ok");
  m.handler.handleInput("\r");
  assert.deepEqual(m.submitted, ["ok"]);
});

test("another trigger as the first key switches mode; deleting back to one character does not", () => {
  const h = aliasHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("-");          // first key: switch to the claude mode
  type(h, "a");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["claude:a"]);

  const k = aliasHarness();
  k.handler.handleInput(">");
  type(k, "x-");
  k.handler.handleInput("\x7f");     // "x-" → "x"
  k.handler.handleInput("\x7f");     // "x" → ""
  type(k, "-v");                       // "-" typed into the empty prompt switches…
  k.handler.handleInput("\r");
  assert.deepEqual(k.submitted, ["claude:v"]);

  const d = aliasHarness();
  d.handler.handleInput("-");
  d.handler.handleInput("\x1b[200~#ab\x1b[201~");
  d.handler.handleInput("\x7f");
  d.handler.handleInput("\x7f");     // "#ab" → "#": a trigger, but reached by deleting
  type(d, "c");
  d.handler.handleInput("\r");
  assert.deepEqual(d.submitted, ["claude:#c"]);
});

/** A mode whose prompt info names a model that ← then ↑/↓ can change. */
function pickerHarness() {
  const models = ["deepseek", "large", "qwen"];
  let index = 0;
  let commits = 0;
  const log: string[] = [];
  const h = makeHarness({
    mode: {
      promptInfo: () => `pi (${models[index]})`,
      picker: () => {
        const before = index;
        log.push("open");
        return {
          cycle(delta: -1 | 1) {
            index = (index + delta + models.length) % models.length;
            log.push(models[index]!);
            return true;
          },
          cancel() { index = before; log.push("cancel"); },
          commit() { commits++; },
        };
      },
    },
  });
  return { ...h, log, model: () => models[index], commits: () => commits };
}

test("← on the empty input highlights the model, ↑/↓ step it, Enter keeps it and sends nothing", () => {
  const h = pickerHarness();
  h.handler.handleInput(">");
  h.screen.length = 0;
  h.handler.handleInput("\x1b[D");
  assert.deepEqual(h.log, ["open"]);
  assert.ok(h.screen.join("").includes("\x1b[7mpi (deepseek)\x1b[27m"), "the model is shown highlighted");
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\x1bOA");   // application cursor mode ↑
  assert.equal(h.model(), "large");
  h.screen.length = 0;
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, [], "Enter only leaves the picker");
  assert.ok(!h.screen.join("").includes("\x1b[7m"), "the highlight is gone");
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hi"]);
  assert.equal(h.model(), "large");
  assert.deepEqual(h.log, ["open", "large", "qwen", "large"]);
});

test("Esc and Ctrl-C restore the model from before ←; typing keeps the pick and types", async () => {
  const h = pickerHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\x03");     // Ctrl-C: back out of the picker, not the mode
  assert.equal(h.model(), "deepseek");

  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\x1b");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(h.model(), "deepseek");

  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\x1b[B");
  type(h, "ok");
  h.handler.handleInput("\r");
  assert.equal(h.model(), "large");
  assert.deepEqual(h.submitted, ["ok"]);
  assert.deepEqual(h.log, ["open", "large", "cancel", "open", "large", "cancel", "open", "large"]);
});

/** A picker with segments left of the model, like agent modes register;
 *  `settings` is the command ← past the leftmost one opens. */
function segmentHarness(settings?: string) {
  const segs = ["h:on", "rw"];
  let focus = segs.length;                    // the model
  const values: Record<string, string> = { "h:on": "h:on", rw: "rw" };
  let commits = 0;
  const h = makeHarness({
    mode: {
      promptInfo: () => "ash (strata/swift)",
      picker: () => ({
        cycle() {
          if (focus === segs.length) return false;
          const key = segs[focus]!;
          values[key] = key === "rw" ? (values[key] === "rw" ? "r" : "rw") : (values[key] === "h:on" ? "h:off" : "h:on");
          return true;
        },
        cancel() { values["h:on"] = "h:on"; values.rw = "rw"; },
        commit() { commits++; },
        segments: () => segs.map((key, i) => ({ text: values[key]!, focused: i === focus })),
        focus(delta: -1 | 1) {
          const next = focus + delta;
          if (next < 0 || next > segs.length) return false;
          focus = next;
          return true;
        },
        card: (columns: number) => [`CARD ${values["h:on"]} ${values.rw} w${columns}`],
        ...(settings ? { settings: () => settings } : {}),
      }),
    },
  });
  return { ...h, values, commits: () => commits };
}

test("segments: ← walks left through them, ↑/↓ change the focused one, → past the model ends", () => {
  const h = segmentHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[D");                 // open: the model is focused
  h.screen.length = 0;
  h.handler.handleInput("\x1b[D");                 // focus rw
  const drawn = h.screen.join("");
  assert.ok(drawn.includes("\x1b[7mrw\x1b[27m"), "rw is highlighted");
  assert.ok(!drawn.includes("\x1b[7mash"), "the model no longer is");
  h.handler.handleInput("\x1b[B");
  assert.equal(h.values.rw, "r");
  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\x1b[A");
  assert.equal(h.values["h:on"], "h:off");
  h.handler.handleInput("\x1b[C");
  h.handler.handleInput("\x1b[C");                 // back on the model
  h.handler.handleInput("\x1b[C");                 // past it: back to the input
  type(h, "go");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["go"]);
  assert.equal(h.values.rw, "r", "the picks stay");
});

test("segments: Enter prints the mode card above the prompt and sends nothing (also kitty Enter)", () => {
  for (const enter of ["\r", "\x1b[13u"]) {
    const h = segmentHarness();
    h.handler.handleInput(">");
    h.handler.handleInput("\x1b[D");
    h.handler.handleInput("\x1b[D");
    h.handler.handleInput("\x1b[B");                // rw → r
    h.screen.length = 0;
    h.handler.handleInput(enter);
    assert.deepEqual(h.submitted, []);
    const drawn = h.screen.join("");
    assert.ok(drawn.includes("CARD h:on r w80\r\n"), `the card is printed for ${JSON.stringify(enter)}`);
    assert.ok(drawn.lastIndexOf("❯") > drawn.indexOf("CARD"), "the prompt is drawn again below it");
    type(h, "x");
    h.handler.handleInput("\r");
    assert.deepEqual(h.submitted, ["x"], "the picker closed: typing goes to the input");
  }
});

test("segments: ← past the leftmost one opens the mode's settings with the picks kept; without settings it stays", async () => {
  const esc = async (h: Harness) => {
    h.handler.handleInput("\x1b");
    await new Promise((resolve) => setTimeout(resolve, 80));
  };
  const h = segmentHarness("/set ?");
  withSetMenu(h);
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[D");                 // the model
  h.handler.handleInput("\x1b[D");                 // rw
  h.handler.handleInput("\x1b[B");                 // rw → r
  h.handler.handleInput("\x1b[D");                 // h:on
  h.screen.length = 0;
  h.handler.handleInput("\x1b[D");                 // past it: the settings
  assert.equal(h.commits(), 1, "the picks are kept and saved");
  assert.equal(h.values.rw, "r");
  const shown = h.screen.join("").replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, "");
  assert.match(shown, /\n {3}access +\n/, "the mode's fields are listed");
  assert.match(shown, /\n {3}label +(\n|$)/);

  h.handler.handleInput("\r");                     // access → its values
  await esc(h);                                    // Esc: back to the fields
  h.handler.handleInput("\x1b[B");                 // label
  h.handler.handleInput("\r");                     // type it
  type(h, "why");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/set", args: "? label why" }]);
  h.screen.length = 0;
  // Set, and back on the fields, on label: Enter types it again.
  h.handler.handleInput("\r");
  type(h, "x");
  await esc(h);                                    // Esc: back to the fields
  h.handler.handleInput("\r");                     // still on label
  type(h, "y");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands.at(-1), { name: "/set", args: "? label y" });
  await esc(h);                                    // Esc on the fields closes them
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hi"]);
  assert.equal(h.commands.length, 2);

  const plain = segmentHarness();
  plain.handler.handleInput(">");
  for (let i = 0; i < 4; i++) plain.handler.handleInput("\x1b[D");
  plain.handler.handleInput("\x1b[B");             // still in the picker, on h
  assert.equal(plain.values["h:on"], "h:off");
});

test("segments: ← past the leftmost one opens settings that are several words deep (/settings keys ?) the same way", async () => {
  const esc = async (h: Harness) => {
    h.handler.handleInput("\x1b");
    await new Promise((resolve) => setTimeout(resolve, 80));
  };
  const h = segmentHarness("/set keys ?");
  withSetMenu(h, "keys");
  h.handler.handleInput(">");
  for (let i = 0; i < 3; i++) h.handler.handleInput("\x1b[D");   // model, rw, h:on
  h.screen.length = 0;
  h.handler.handleInput("\x1b[D");                 // past it: the settings
  const shown = h.screen.join("").replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, "");
  assert.match(shown, /\n {3}access +\n/, "the key's fields are listed");

  h.handler.handleInput("\r");                     // access → its values
  await esc(h);                                    // Esc: back to the fields
  h.handler.handleInput("\x1b[B");                 // label
  h.handler.handleInput("\r");                     // type it
  type(h, "why");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/set", args: "keys ? label why" }]);
  // Set, and back on the fields, on label: Enter types it again.
  h.handler.handleInput("\r");
  type(h, "y");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands.at(-1), { name: "/set", args: "keys ? label y" });
});

test("segments: Esc restores every segment", async () => {
  const h = segmentHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\x1b");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(h.values.rw, "rw");
});

test("a segment with after: true is drawn right of the model; the model is focused only when no segment is", () => {
  let focus = 1;                              // 1: the model, 2: the thinking level
  const h = makeHarness({
    mode: {
      promptInfo: () => "ash (strata/swift)",
      picker: () => ({
        cycle: () => false,
        cancel() { focus = 1; },
        segments: () => [
          { text: "h:on", focused: focus === 0 },
          { text: "think:high", focused: focus === 2, after: true },
        ],
        focus(delta: -1 | 1) {
          const next = focus + delta;
          if (next < 0 || next > 2) return false;
          focus = next;
          return true;
        },
      }),
    },
  });
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[D");                 // open: the model is focused
  h.screen.length = 0;
  h.handler.handleInput("\x1b[C");                 // → the thinking level, right of the model
  const drawn = h.screen.join("");
  assert.ok(drawn.includes("\x1b[7mthink:high\x1b[27m"), "the thinking level is highlighted");
  assert.ok(drawn.indexOf("ash (strata/swift)") < drawn.indexOf("think:high"), "drawn after the model");
  assert.ok(!drawn.includes("\x1b[7mash (strata/swift)\x1b[27m"), "the model no longer is");

  h.screen.length = 0;
  h.handler.handleInput("\x1b[D");                 // ← back on the model
  const back = h.screen.join("");
  assert.ok(back.includes("\x1b[7mash (strata/swift)\x1b[27m"), "the model is focused when no segment is");
  assert.ok(!back.includes("\x1b[7mthink:high\x1b[27m"));
  assert.ok(back.indexOf("ash (strata/swift)") < back.indexOf("think:high"), "and the level stays right of it");
});

test("segments: ← reaches a segment left of the model, and typing on it searches instead of typing", async () => {
  // A picker like the agent modes': an agent segment left of the model that
  // ↑/↓ steps and typing searches.
  const names = ["agent:none", "agent:orchestrator", "agent:reviewer"];
  let focus = 3;                               // 0: h, 1: rw, 2: agent, 3: the model
  let pick = 0;
  let shown = [0, 1, 2];
  const queries: string[] = [];
  const h = makeHarness({
    escapeIsPrefix: false,
    mode: {
      promptInfo: () => "claude-code (opus)",
      picker: () => ({
        cycle(delta: -1 | 1) {
          if (focus !== 2) return false;
          const at = shown.indexOf(pick);
          pick = shown[(at + delta + shown.length) % shown.length]!;
          return true;
        },
        cancel() { pick = 0; shown = [0, 1, 2]; },
        segments: () => [
          { text: "h:on", focused: focus === 0 },
          { text: "rw", focused: focus === 1 },
          { text: names[pick]!, focused: focus === 2 },
        ],
        focus(delta: -1 | 1) {
          const next = focus + delta;
          if (next < 0 || next > 3) return false;
          focus = next;
          return true;
        },
        search(q: string) {
          if (focus !== 2) return false;
          queries.push(q);
          shown = names.flatMap((n, i) => (n.includes(q) ? [i] : []));
          if (shown.length > 0 && !shown.includes(pick)) pick = shown[0]!;
          return true;
        },
        choices: () => shown.map((i) => ({ name: names[i]!, selected: i === pick })),
      }),
    },
  });
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[D");                 // open: the model is focused
  h.screen.length = 0;
  h.handler.handleInput("\x1b[D");                 // ← the agent segment, left of the model
  const drawn = h.screen.join("");
  assert.ok(drawn.includes("\x1b[7magent:none\x1b[27m"), "the agent segment is highlighted");
  assert.ok(drawn.indexOf("agent:none") < drawn.indexOf("claude-code (opus)"), "drawn left of the model");

  h.screen.length = 0;
  type(h, "review");
  assert.deepEqual(queries, ["r", "re", "rev", "revi", "revie", "review"], "typing searches, nothing is typed");
  assert.deepEqual(h.submitted, []);
  const searched = h.screen.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[78]/g, "");
  assert.ok(searched.includes("agent:reviewer"), "the first match is picked");
  assert.match(searched, /⌕ review/, "the search is shown");
  h.handler.handleInput("\x1b[B");                 // ↓ through the matches only
  assert.equal(names[pick], "agent:reviewer", "one match: ↓ cannot step off it");
  h.handler.handleInput("\x7f");                   // ⌫ takes a letter back
  assert.equal(queries.at(-1), "revie");

  await esc(h);                                    // Esc restores the pick from before ←
  assert.equal(names[pick], "agent:none");
  type(h, "q");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["q"], "typing after the picker types into the input again");
});

test("the picker saves what it keeps — Enter, → past the model, a key typed, ⌫ — and nothing on Esc", async () => {
  const enter = segmentHarness();
  enter.handler.handleInput(">");
  enter.handler.handleInput("\x1b[D");
  enter.handler.handleInput("\x1b[D");
  enter.handler.handleInput("\x1b[B");             // rw → r
  enter.handler.handleInput("\r");                 // the card: the pick stays
  assert.equal(enter.commits(), 1, "Enter keeps the pick and saves it, once");

  const right = segmentHarness();
  right.handler.handleInput(">");
  right.handler.handleInput("\x1b[D");
  right.handler.handleInput("\x1b[D");
  right.handler.handleInput("\x1b[B");
  right.handler.handleInput("\x1b[C");
  right.handler.handleInput("\x1b[C");             // past the model: back to the input
  assert.equal(right.commits(), 1, "→ past the rightmost saves it, once");

  const typed = pickerHarness();
  typed.handler.handleInput(">");
  typed.handler.handleInput("\x1b[D");
  typed.handler.handleInput("\x1b[B");
  type(typed, "ok");
  assert.equal(typed.commits(), 1, "the first key typed closes the picker and saves it, once");

  const backspace = pickerHarness();
  backspace.handler.handleInput(">");
  backspace.handler.handleInput("\x1b[D");
  backspace.handler.handleInput("\x1b[B");
  backspace.handler.handleInput("\x7f");           // ⌫ on the empty input
  assert.equal(backspace.commits(), 1, "⌫ on the empty input saves it, once");

  const esc = pickerHarness();
  esc.handler.handleInput(">");
  esc.handler.handleInput("\x1b[D");
  esc.handler.handleInput("\x1b[B");
  esc.handler.handleInput("\x03");                 // Ctrl-C
  await new Promise((resolve) => setTimeout(resolve, 80));
  esc.handler.handleInput("\x1b[D");
  esc.handler.handleInput("\x1b[B");
  esc.handler.handleInput("\x1b");                 // Esc
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(esc.commits(), 0, "Esc and Ctrl-C restore instead: nothing is saved");
});

test("← moves through the text first; a mode without a picker keeps ← and ↑ as before", () => {
  const h = pickerHarness();
  h.handler.handleInput(">");
  type(h, "ab");
  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\x1b[D");   // cursor at the start of the text
  assert.deepEqual(h.log, []);
  h.handler.handleInput("\x1b[D");   // one more: the model
  assert.deepEqual(h.log, ["open"]);
  h.handler.handleInput("\x1b[C");   // → back to the text, the cursor where it was
  type(h, "X");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["Xab"]);

  const plain = makeHarness();
  plain.handler.handleInput(">");
  type(plain, "first");
  plain.handler.handleInput("\r");
  plain.handler.handleInput(">");
  plain.handler.handleInput("\x1b[D");
  plain.handler.handleInput("\x1b[A"); // history, as without the picker
  plain.handler.handleInput("\r");
  assert.deepEqual(plain.submitted, ["first", "first"]);
});

test("fish: after typed text, keys that accept the autosuggestion leave the line unknown", () => {
  for (const accept of ["\x1b[C", "\x1bOC", "\x1b[F", "\x1b[1;3C", "\x05", "\x06"]) {
    const h = aliasHarness();
    type(h, "ec");
    h.handler.handleInput(accept);       // fish: "ec" + suggestion → "echo hi"
    h.handler.handleInput("\x7f");
    h.handler.handleInput("\x7f");       // fish still holds "echo "
    h.handler.handleInput("#");
    assert.equal(h.ptyWrites.at(-1), "#", `${JSON.stringify(accept)}: # stays shell text`);
  }
  // On an empty line there is nothing to accept: → then # still opens the mode.
  const e = aliasHarness();
  e.handler.handleInput("\x1b[C");
  e.handler.handleInput("#");
  type(e, "q");
  e.handler.handleInput("\r");
  assert.deepEqual(e.submitted, ["q"]);
});

test("kitty keyboard protocol (fish 4 in Ghostty): Ctrl and Alt keys are tracked like legacy bytes", () => {
  const ctrl = (letter: string) => `\x1b[${letter.charCodeAt(0)};5u`;
  // Ctrl-R / Ctrl-P recall history and Alt-. inserts a word: the line is unknown.
  for (const fill of [ctrl("r"), ctrl("p"), "\x1b[46;3u"]) {
    const h = aliasHarness();
    h.handler.handleInput(fill);
    h.handler.handleInput("#");
    assert.equal(h.ptyWrites.at(-1), "#", `${JSON.stringify(fill)}: # stays shell text`);
    assert.equal(h.ptyWrites.at(-2), fill, "the key itself reaches the shell unchanged");
  }
  // Ctrl-C and Ctrl-U empty the line again: the next # opens the mode.
  for (const clear of [ctrl("c"), ctrl("u")]) {
    const h = aliasHarness();
    type(h, "abc");
    h.handler.handleInput(ctrl("r"));
    h.handler.handleInput(clear);
    h.handler.handleInput("#");
    type(h, "q");
    h.handler.handleInput("\r");
    assert.deepEqual(h.submitted, ["q"], `${JSON.stringify(clear)} clears the line`);
  }
  // Ctrl-K with alternate-key fields and Caps Lock still reads as Ctrl-K (keeps unknown).
  const k = aliasHarness();
  k.handler.handleInput(ctrl("r"));
  k.handler.handleInput("\x1b[107:75;69u");
  k.handler.handleInput("#");
  assert.equal(k.ptyWrites.at(-1), "#");
});

test("kitty keyboard protocol: Ctrl-C still cancels a running agent", () => {
  const cancels: number[] = [];
  const h = makeHarness({ agentActive: () => true });
  h.bus.on("agent:cancel-request", () => cancels.push(1));
  h.handler.handleInput("\x1b[99;5u");
  h.handler.handleInput("\x03");
  assert.equal(cancels.length, 2);
});

test("kitty keyboard protocol: Esc (\\x1b[27u) clears the text, then leaves the mode, and backs out of the model picker", () => {
  const h = makeHarness({ escapeIsPrefix: false });
  h.handler.handleInput(">");
  type(h, "half a question");
  h.handler.handleInput("\x1b[27u");
  h.handler.handleInput("\x1b[27u");
  h.handler.handleInput("x");
  assert.equal(h.ptyWrites.at(-1), "x", "back at the shell");
  assert.deepEqual(h.submitted, []);

  const p = pickerHarness();
  p.handler.handleInput(">");
  p.handler.handleInput("\x1b[D");
  p.handler.handleInput("\x1b[B");
  p.handler.handleInput("\x1b[27u");
  assert.equal(p.model(), "deepseek");
  type(p, "still here");
  p.handler.handleInput("\r");
  assert.deepEqual(p.submitted, ["still here"]);
});

test("kitty keyboard protocol: Ctrl+T (thinking on/off) reaches its listener during a run and at the prompt", () => {
  const keys: string[] = [];
  const running = makeHarness({ agentActive: () => true });
  running.bus.on("input:keypress", (e) => keys.push(e.key));
  running.handler.handleInput("\x1b[116;5u");
  const idle = makeHarness();
  idle.bus.on("input:keypress", (e) => keys.push(e.key));
  idle.handler.handleInput("\x1b[116;5u");
  assert.deepEqual(keys, ["\x14", "\x14"]);
});

test("!command in a shellEscape mode runs it at the shell prompt instead of asking the agent", () => {
  const h = makeHarness({ mode: { shellEscape: true } });
  const escaped: { id: string; command: string }[] = [];
  h.bus.on("input-mode:shell-command", (e) => escaped.push(e));
  type(h, ">!ls -la\r");
  assert.deepEqual(h.submitted, []);
  assert.deepEqual(escaped, [{ id: "agent", command: "ls -la" }]);
  assert.equal(h.ptyWrites.at(-1), "ls -la\r", "typed into the shell and entered");
});

test("!command stays a query in a mode without shellEscape, and a lone ! is a query too", () => {
  const plain = makeHarness();
  type(plain, ">!ls\r");
  assert.deepEqual(plain.submitted, ["!ls"]);

  const escaping = makeHarness({ mode: { shellEscape: true } });
  type(escaping, ">!\r");
  assert.deepEqual(escaping.submitted, ["!"]);
});

test("input-mode:run opens the mode and submits; never over typing, a running agent or an open mode", () => {
  const h = makeHarness();
  h.bus.emit("input-mode:run", { id: "agent", query: "explain" });
  assert.deepEqual(h.submitted, ["explain"]);
  let saved = "";
  try { saved = readFileSync(HISTORY_FILE, "utf-8"); } catch { /* none written */ }
  assert.ok(!saved.includes("explain"), "not saved as typed input");

  type(h, "l");                                        // your own typing at the shell prompt
  h.bus.emit("input-mode:run", { id: "agent", query: "late" });
  assert.deepEqual(h.submitted, ["explain"]);

  let agentActive = true;
  const busy = makeHarness({ agentActive: () => agentActive });
  busy.bus.emit("input-mode:run", { id: "agent", query: "during a turn" });
  agentActive = false;
  type(busy, ">half");
  busy.bus.emit("input-mode:run", { id: "agent", query: "over an open mode" });
  busy.bus.emit("input-mode:run", { id: "nope", query: "unknown mode" });
  assert.deepEqual(busy.submitted, []);
});

test("fish: a lone Esc at the shell prompt leaves the line empty, so a trigger still opens its mode", () => {
  for (const esc of ["\x1b", "\x1b[27u"]) {
    const h = makeHarness({ escapeIsPrefix: false });
    h.handler.handleInput(esc);
    h.handler.handleInput(esc);
    h.handler.handleInput(">");
    type(h, "hi");
    h.handler.handleInput("\r");
    assert.deepEqual(h.submitted, ["hi"], `after ${JSON.stringify(esc)} twice`);
  }
});

test("bash/zsh: the key after a lone Esc is an Alt key for the shell; one that may fill the line keeps triggers off", () => {
  const h = makeHarness({ escapeIsPrefix: true });
  h.handler.handleInput("\x1b");
  h.handler.handleInput(">");          // M-> (end of history): the shell's, not a trigger
  assert.deepEqual(h.ptyWrites, ["\x1b", ">"]);
  h.handler.handleInput(">");          // the line is still empty: this one opens the mode
  type(h, "q");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["q"]);

  const k = makeHarness({ escapeIsPrefix: true });
  k.handler.handleInput("\x1b");
  k.handler.handleInput(".");          // M-. inserts the last argument
  k.handler.handleInput(">");
  assert.ok(k.ptyWrites.includes(">"), "the trigger is typed text on a filled line");
  k.handler.handleInput("\x15");       // Ctrl-U: empty again
  k.handler.handleInput(">");
  type(k, "q");
  k.handler.handleInput("\r");
  assert.deepEqual(k.submitted, ["q"]);
});

/** A lone Esc in a mode is read once no sequence follows it (50 ms). */
async function esc(h: Harness): Promise<void> {
  h.handler.handleInput("\x1b");
  await new Promise((r) => setTimeout(r, 80));
}

test("Esc on an empty agent prompt lists the earlier prompts; Enter goes back to one and puts it in the input", async () => {
  const rewound: string[] = [];
  const points = [{ id: "a", text: "first question" }, { id: "b", text: "second\nquestion" }];
  const h = makeHarness({
    escapeIsPrefix: false,
    mode: { rewindPoints: () => points, rewind: (id: string) => { rewound.push(id); return true; } },
  });
  h.handler.handleInput(">");
  h.screen.length = 0;
  await esc(h);
  const shown = h.screen.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[78]/g, "");
  assert.match(shown, /second\s+your last prompt/, "newest first, its first line");
  assert.match(shown, /first question\s+2 prompts back/);
  assert.match(shown, /go back to this prompt/);
  h.handler.handleInput("\x1b[B");     // ↓ to "first question"
  h.handler.handleInput("\r");
  assert.deepEqual(rewound, ["a"]);
  assert.deepEqual(h.submitted, [], "going back sends nothing");
  type(h, " again");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["first question again"]);
});

test("Esc steps back: typed text, then the list of earlier prompts, then out of the mode", async () => {
  const h = makeHarness({ escapeIsPrefix: false, mode: { rewindPoints: () => [{ id: "a", text: "q" }], rewind: () => true } });
  h.handler.handleInput(">");
  type(h, "draft");
  await esc(h);                        // clears "draft", still in the mode
  type(h, "x");
  h.handler.handleInput("\x7f");
  await esc(h);                        // opens the list
  await esc(h);                        // leaves the mode
  h.handler.handleInput("y");
  assert.equal(h.ptyWrites.at(-1), "y", "back at the shell");
  assert.deepEqual(h.submitted, []);

  // Nothing to go back to: Esc on the empty prompt leaves at once.
  const k = makeHarness({ escapeIsPrefix: false, mode: { rewindPoints: () => [] } });
  k.handler.handleInput(">");
  await esc(k);
  k.handler.handleInput("z");
  assert.equal(k.ptyWrites.at(-1), "z");
});

test("typing while the model is picked searches: the matches are listed, ⌫ takes a letter back, Esc restores", async () => {
  const models = ["deepseek-v4", "large", "deepseek-r2"];
  let index = 1;
  let shown = [0, 1, 2];
  const queries: string[] = [];
  const h = makeHarness({
    escapeIsPrefix: false,
    mode: {
      promptInfo: () => `pi (${models[index]})`,
      picker: () => {
        const before = index;
        return {
          cycle(delta: -1 | 1) {
            const at = shown.indexOf(index);
            index = shown[(at + delta + shown.length) % shown.length]!;
            return true;
          },
          cancel() { index = before; shown = [0, 1, 2]; },
          search(q: string) {
            queries.push(q);
            shown = models.flatMap((m, i) => (m.includes(q) ? [i] : []));
            if (shown.length > 0 && !shown.includes(index)) index = shown[0]!;
            return true;
          },
          choices: () => shown.map((i) => ({ name: models[i]!, selected: i === index, match: [0, queries.at(-1)!.length] as [number, number] })),
        };
      },
    },
  });
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[D");
  h.screen.length = 0;
  type(h, "deep");
  assert.deepEqual(queries, ["d", "de", "dee", "deep"]);
  const shownText = h.screen.join("");
  assert.ok(shownText.includes("\x1b[1;4mdeep"), "the matched letters of the pick are highlighted");
  assert.ok(shownText.includes("\x1b[1;97mdeep"), "and of the other matches");
  assert.match(shownText.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[78]/g, ""), /⌕ deep/);
  h.handler.handleInput("\x1b[B");
  assert.equal(models[index], "deepseek-r2");
  h.handler.handleInput("\x7f");
  assert.equal(queries.at(-1), "dee", "⌫ takes a letter back");
  assert.deepEqual(h.ptyWrites.filter((w) => w !== "\x15"), [], "nothing reached the shell");
  await esc(h);
  assert.equal(models[index], "large", "Esc restores the model from before ←");
  type(h, "q");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["q"], "typing after the picker types into the input again");
});

// ── A mode stays open until you leave it ─────────────────────────

/** The modes you keep talking in (access rw, r, j): answer, stay, take !command. */
const stayingMode = { shellEscape: true, leaveAfterAnswer: () => false };

/** A shell:command-done as the output parser emits it. */
function commandDone(h: Harness, command: string): void {
  h.bus.emit("shell:command-done", { command, output: "", outputRaw: "", cwd: "/tmp", exitCode: 0 });
}

test("a staged command waits in the mode's line as !command; Enter runs it there, nothing is sent to the agent", () => {
  const h = makeHarness({ mode: stayingMode });
  h.handler.handleInput(">");
  type(h, "what now?");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["what now?"]);

  h.screen.length = 0;
  const written = h.ptyWrites.length;
  assert.equal(h.handler.handleProcessingDone("!ls -la"), true, "the mode is open again");
  assert.ok(h.screen.join("").includes("!ls -la"), "the command is drawn in its line, as if typed");
  assert.deepEqual(h.ptyWrites.slice(written).filter((w) => w !== "\x15"), [], "nothing went to the shell prompt");

  h.handler.handleInput("\r");
  assert.deepEqual(h.ptyWrites.slice(-1), ["ls -la\r"], "Enter ran it at the shell prompt, without the !");
  assert.deepEqual(h.submitted, ["what now?"], "the command is not a query");
});

test("a terminal-only mode has no line to return to: handleProcessingDone(\"!…\") says so", () => {
  const h = makeHarness({ mode: { shellEscape: true, leaveAfterAnswer: () => true } });
  h.handler.handleInput(">");
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.equal(h.handler.handleProcessingDone("!ls"), false, "the command has to take the shell's prompt");

  // No query at all: nothing to return to either.
  const k = makeHarness();
  assert.equal(k.handler.handleProcessingDone("!df -h"), false);
});

test("!ls typed in a mode runs at the shell and the mode comes back, on its own key, once the prompt is drawn", async () => {
  const h = makeHarness({ aliases: ["#"], mode: stayingMode });
  h.handler.handleInput("#");
  type(h, "!ls");
  h.handler.handleInput("\r");
  assert.equal(h.ptyWrites.at(-1), "ls\r", "the command went to the shell, without the !");
  assert.deepEqual(h.submitted, []);

  commandDone(h, "ls");
  h.screen.length = 0;
  h.bus.emit("shell:prompt-ready", {});
  assert.equal(h.ptyWrites.at(-1), "ls\r", "not at once: the rest of the prompt reaches the terminal first");
  await new Promise((r) => setTimeout(r, 80));
  assert.match(h.screen.join(""), /\x1b\[35m\x1b\[1m# /, "open again, with the alias it was opened with");
  const written = h.ptyWrites.length;
  type(h, "and then?");
  assert.equal(h.ptyWrites.length, written, "typing goes to the mode, not the shell");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["and then?"], "the conversation goes on; the command was not a query");
});

test("a terminal-only mode does not come back after !command", async () => {
  const h = makeHarness({ mode: { shellEscape: true, leaveAfterAnswer: () => true } });
  h.handler.handleInput(">");
  type(h, "!ls");
  h.handler.handleInput("\r");
  commandDone(h, "ls");
  h.bus.emit("shell:prompt-ready", {});
  await new Promise((r) => setTimeout(r, 80));
  h.handler.handleInput("x");
  assert.equal(h.ptyWrites.at(-1), "x", "back at the shell, as after an answer");
});

// ── !!command: the agent looks at the result ─────────────────────

/** The command ended and the shell drew its prompt; wait for the mode to be back. */
async function commandOver(h: Harness, command: string): Promise<void> {
  commandDone(h, command);
  h.bus.emit("shell:prompt-ready", {});
  await new Promise((r) => setTimeout(r, 80));
}

test("!!command runs in the shell as !command does, and its end asks the agent what happened", async () => {
  const shown: string[] = [];
  const h = makeHarness({
    aliases: ["#"],
    mode: stayingMode,
    define: { "shell:show-last-command-once": () => { shown.push("last"); } },
  });
  const signs: string[] = [];
  h.bus.on("input-mode:query", (e) => signs.push(e.promptIcon));
  h.handler.handleInput("#");
  type(h, "!!make test\r");
  assert.equal(h.ptyWrites.at(-1), "make test\r", "the shell gets the command, without the !!");
  assert.deepEqual(h.submitted, [], "nothing is asked while it runs");

  await commandOver(h, "make test");
  assert.equal(h.submitted.length, 1);
  assert.match(h.submitted[0]!, /`make test`/, "the question names the command");
  assert.deepEqual(shown, ["last"], "its output goes along, also with history off");
  assert.deepEqual(signs, ["#"], "asked on the key it was typed in");
});

test("a command staged after !!command waits as !!command; after any other question as !command", async () => {
  const h = makeHarness({ mode: stayingMode });
  type(h, ">!!make test\r");
  await commandOver(h, "make test");
  assert.equal(h.handler.handleProcessingDone("!make install"), true);
  h.handler.handleInput("\r");
  assert.equal(h.ptyWrites.at(-1), "make install\r", "Enter runs the follow-up");
  await commandOver(h, "make install");
  assert.equal(h.submitted.length, 2, "and the agent looks at that one too");

  assert.equal(h.handler.handleProcessingDone(), true);
  type(h, "how do I list files?\r");
  assert.equal(h.handler.handleProcessingDone("!ls"), true);
  h.handler.handleInput("\r");
  await commandOver(h, "ls");
  assert.equal(h.submitted.length, 3, "a plain question's command is not watched");
});

test("!!command in a terminal-only mode asks once, and then leaves you at the shell", async () => {
  const h = makeHarness({ mode: { shellEscape: true, leaveAfterAnswer: () => true } });
  type(h, ">!!df -h\r");
  await commandOver(h, "df -h");
  assert.equal(h.submitted.length, 1);
  assert.equal(h.handler.handleProcessingDone("!du -sh ."), false, "a staged command takes the shell's prompt");
});

test("keys the !!command itself took (a pager's arrows) do not lose the question", async () => {
  const h = makeHarness({ mode: stayingMode });
  type(h, ">!!git log\r");
  h.handler.handleInput("\x1b[A");
  await commandOver(h, "git log");
  assert.equal(h.submitted.length, 1);
});

test("a !!command that never started (an open quote, then Ctrl-C) asks nothing about your next command", async () => {
  const h = makeHarness({ mode: stayingMode });
  type(h, ">!!echo \"half\r");
  h.handler.handleInput("\x03"); // the harness's shell is idle: nothing ran
  type(h, "ls\r");
  await commandOver(h, "ls");
  assert.deepEqual(h.submitted, []);
});

test("a lone !! is a query, and so is !!command in a mode without shellEscape", () => {
  const escaping = makeHarness({ mode: stayingMode });
  type(escaping, ">!!\r");
  assert.deepEqual(escaping.submitted, ["!!"]);
  const plain = makeHarness();
  type(plain, ">!!ls\r");
  assert.deepEqual(plain.submitted, ["!!ls"]);
});

test("typing at the shell prompt while the !command runs keeps the mode closed", async () => {
  const h = makeHarness({ mode: stayingMode });
  h.handler.handleInput(">");
  type(h, "!make");
  h.handler.handleInput("\r");
  h.handler.handleInput("m");              // typed at the shell prompt meanwhile
  commandDone(h, "make");
  h.bus.emit("shell:prompt-ready", {});
  await new Promise((r) => setTimeout(r, 80));
  h.handler.handleInput("y");
  assert.equal(h.ptyWrites.at(-1), "y", "still at the shell: your typing was not taken over");
  assert.deepEqual(h.submitted, []);
});

test("input-mode:activate fires when the user opens a mode, never when it comes back by itself", async () => {
  const opened: Array<{ id: string; key: string }> = [];
  const h = makeHarness({ aliases: ["#"], mode: stayingMode });
  h.bus.on("input-mode:activate", (e) => opened.push(e));

  // The trigger keystroke, then an alias: each opens a prompt, on that key.
  h.handler.handleInput(">");
  h.handler.handleInput("\x03");
  h.handler.handleInput("#");
  assert.deepEqual(opened, [{ id: "agent", key: ">" }, { id: "agent", key: "#" }]);

  // The answer comes back in the prompt the query was asked in.
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.equal(h.handler.handleProcessingDone(), true);
  assert.equal(opened.length, 2, "the mode returning after an answer is the same prompt");

  // So does a /command that leaves the mode open.
  type(h, "/help\r");
  assert.deepEqual(h.commands.map((c) => c.name), ["/help"]);
  assert.equal(opened.length, 2, "the mode a command returns to is the same prompt");

  // And a !command bringing it back.
  type(h, "!ls\r");
  commandDone(h, "ls");
  h.bus.emit("shell:prompt-ready", {});
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(opened.length, 2, "the mode back after !command is the same prompt");

  // input-mode:run does open one: on the key the mode was last opened with.
  h.handler.handleInput("\x03");
  h.bus.emit("input-mode:run", { id: "agent", query: "explain" });
  assert.deepEqual(h.submitted, ["hi", "explain"]);
  assert.deepEqual(opened.at(-1), { id: "agent", key: "#" });
  assert.equal(opened.length, 3);
});

test("Ctrl-C leaves an open mode, dropping what was typed; the kitty form too", () => {
  const empty = makeHarness();
  empty.handler.handleInput(">");
  empty.handler.handleInput("\x03");
  empty.handler.handleInput("x");
  assert.equal(empty.ptyWrites.at(-1), "x", "the mode is closed");

  const typed = makeHarness();
  typed.handler.handleInput(">");
  type(typed, "half a question");
  typed.handler.handleInput("\x03");
  typed.handler.handleInput("x");
  assert.equal(typed.ptyWrites.at(-1), "x", "closed, and typing reaches the shell again");
  typed.handler.handleInput("\x15");       // the shell's line cleared
  typed.handler.handleInput(">");
  typed.handler.handleInput("\r");
  assert.deepEqual(typed.submitted, [], "the mode opens on an empty input: the draft is gone");

  const kitty = makeHarness();
  kitty.handler.handleInput(">");
  type(kitty, "draft");
  kitty.handler.handleInput("\x1b[99;5u");
  kitty.handler.handleInput("z");
  assert.equal(kitty.ptyWrites.at(-1), "z", "Ctrl-C from the kitty protocol leaves too");
});

test("Ctrl-C during an agent turn cancels the turn and leaves the mode alone", () => {
  const cancels: number[] = [];
  let active = false;
  const h = makeHarness({ agentActive: () => active });
  h.bus.on("agent:cancel-request", () => cancels.push(1));
  h.handler.handleInput(">");
  type(h, "half a thought");
  active = true;
  h.handler.handleInput("\x03");
  assert.equal(cancels.length, 1, "the turn is cancelled");
  active = false;
  const written = h.ptyWrites.length;
  type(h, " still here");
  assert.equal(h.ptyWrites.length, written, "the mode is still open: nothing reached the shell");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["half a thought still here"], "and the draft is kept");
});

// ── Typing while the agent works (steering) ──────────────────────

/** A turn asked in the `>` mode; `active` says the agent is still working. */
function askAndRun(): { h: Harness; drafts: Array<{ text: string; queued: number }>; cancel: () => void } {
  const turn = { active: false };
  const h = makeHarness({ agentActive: () => turn.active });
  const drafts: Array<{ text: string; queued: number }> = [];
  h.bus.on("input:steer-draft", (e) => drafts.push(e));
  h.handler.handleInput(">");
  type(h, "first");
  h.handler.handleInput("\r");
  turn.active = true;
  return { h, drafts, cancel: () => { turn.active = false; } };
}

test("typing during a turn waits in a steer draft; Backspace takes a letter back, Enter sends it", () => {
  const { h, drafts } = askAndRun();
  const steers: string[] = [];
  h.bus.on("agent:steer", (e) => steers.push(e.text));

  h.handler.handleInput("hi");
  h.handler.handleInput("\x7f");
  h.handler.handleInput("o");
  assert.deepEqual(drafts.at(-1), { text: "ho", queued: 0 }, "the draft is what you typed, Backspace included");
  assert.deepEqual(steers, [], "nothing is sent before Enter");

  h.handler.handleInput("\r");
  assert.deepEqual(steers, ["ho"]);
  assert.deepEqual(drafts.at(-1), { text: "", queued: 1 }, "no backend took it: it waits for the turn's end");
});

test("a steer ash takes is not kept here", () => {
  const { h, drafts } = askAndRun();
  const steers: string[] = [];
  h.bus.on("agent:steer", ({ text }) => {
    steers.push(text);
    h.bus.emit("agent:steer-queued", { text, depth: 1 });
  });
  type(h, "more");
  h.handler.handleInput("\r");
  assert.deepEqual(steers, ["more"]);
  assert.deepEqual(drafts.at(-1), { text: "", queued: 0 }, "ash has it: nothing waits here");
});

test("a query no backend took is asked as the next query of the same mode when the turn ends", () => {
  const { h, drafts, cancel } = askAndRun();
  assert.deepEqual(h.submitted, ["first"]);
  type(h, "also this");
  h.handler.handleInput("\r");
  assert.deepEqual(drafts.at(-1), { text: "", queued: 1 });

  cancel();
  assert.equal(h.handler.handleProcessingDone(), true, "the mode opens again for it");
  assert.deepEqual(h.submitted, ["first", "also this"]);
  assert.deepEqual(drafts.at(-1), { text: "", queued: 0 });
});

test("a draft never sent waits in the reopened mode's input, over a staged command", () => {
  const { h, drafts, cancel } = askAndRun();
  type(h, "not sent");
  cancel();
  assert.equal(h.handler.handleProcessingDone("!ls -la"), true);

  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["first", "not sent"], "the draft wins over the staged command");
  assert.deepEqual(drafts.at(-1), { text: "", queued: 0 }, "the input has it now");
});

test("Ctrl-C during a turn drops the steer draft and still cancels", () => {
  const { h, drafts, cancel } = askAndRun();
  const cancels: number[] = [];
  h.bus.on("agent:cancel-request", () => cancels.push(1));
  type(h, "half");
  h.handler.handleInput("\x03");
  assert.equal(cancels.length, 1, "the turn is cancelled");
  assert.deepEqual(drafts.at(-1), { text: "", queued: 0 });
  type(h, "z");
  assert.deepEqual(drafts.at(-1), { text: "z", queued: 0 }, "typing after the cancel starts over");
  cancel();
});

test("Ctrl-O in an open mode reaches its listener and is not typed into the input", () => {
  const h = makeHarness();
  const keys: string[] = [];
  h.bus.on("input:keypress", (e) => keys.push(e.key));
  h.handler.handleInput(">");
  type(h, "hi");
  h.handler.handleInput("\x0f");
  assert.deepEqual(keys, ["\x0f"]);
  h.handler.handleInput("!");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hi!"], "Ctrl-O left the line alone");
});

test("← steps back into the steer draft, so a letter lands mid-line", () => {
  const { h, drafts } = askAndRun();
  type(h, "helo");
  h.handler.handleInput("\x1b[D");
  type(h, "l");
  assert.deepEqual(drafts.at(-1), { text: "hello", queued: 0 });
});

test("Home/End and Ctrl-A/Ctrl-E move in the steer draft", () => {
  const { h, drafts } = askAndRun();
  type(h, "bc");
  h.handler.handleInput("\x1b[H");
  type(h, "a");
  assert.deepEqual(drafts.at(-1)?.text, "abc", "Home went to the start");
  h.handler.handleInput("\x1b[F");
  type(h, "d");
  assert.deepEqual(drafts.at(-1)?.text, "abcd", "End went to the end");
  h.handler.handleInput("\x01");
  type(h, "0");
  assert.deepEqual(drafts.at(-1)?.text, "0abcd", "Ctrl-A went to the start");
  h.handler.handleInput("\x05");
  type(h, "!");
  assert.deepEqual(drafts.at(-1)?.text, "0abcd!", "Ctrl-E went to the end");
});

test("Ctrl-U empties the steer draft back to its start, Ctrl-W takes a word, Delete goes forward", () => {
  const { h, drafts } = askAndRun();
  type(h, "one two");
  h.handler.handleInput("\x17");
  assert.deepEqual(drafts.at(-1)?.text, "one ", "Ctrl-W took the last word");
  h.handler.handleInput("\x15");
  assert.deepEqual(drafts.at(-1)?.text, "", "Ctrl-U took the rest");
  type(h, "abc");
  h.handler.handleInput("\x01");
  h.handler.handleInput("\x1b[3~");
  assert.deepEqual(drafts.at(-1)?.text, "bc", "Delete took the letter under the caret");
});

test("Esc drops the steer draft, Enter sends what you edited", () => {
  const { h, drafts } = askAndRun();
  const steers: string[] = [];
  h.bus.on("agent:steer", (e) => steers.push(e.text));
  type(h, "drft");
  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\x1b[D");
  type(h, "a");
  assert.deepEqual(drafts.at(-1)?.text, "draft");
  h.handler.handleInput("\x1b");
  assert.deepEqual(drafts.at(-1), { text: "", queued: 0 }, "Esc cleared it");
  assert.deepEqual(steers, [], "and sent nothing");
  type(h, "kept");
  h.handler.handleInput("\r");
  assert.deepEqual(steers, ["kept"]);
});

test("Esc on an empty steer line opens the last side panel again; with a draft it only clears it", () => {
  const turn = { active: false };
  let reopened = 0;
  const h = makeHarness({
    agentActive: () => turn.active,
    define: { "side:reopen-last": () => { reopened++; return true; } },
  });
  h.handler.handleInput(">");
  type(h, "first");
  h.handler.handleInput("\r");
  turn.active = true;
  type(h, "draft");
  h.handler.handleInput("\x1b");
  assert.equal(reopened, 0, "Esc with a draft clears the draft, no panel");
  h.handler.handleInput("\x1b");
  assert.equal(reopened, 1, "Esc on the empty line opens the last side panel");
});

test("Ctrl-T and Ctrl-O during a turn are keys, never text", () => {
  const { h, drafts } = askAndRun();
  const keys: string[] = [];
  h.bus.on("input:keypress", (e) => keys.push(e.key));
  type(h, "hi");
  h.handler.handleInput("\x14");
  h.handler.handleInput("\x0f");
  assert.deepEqual(keys, ["\x14", "\x0f"]);
  assert.deepEqual(drafts.at(-1), { text: "hi", queued: 0 }, "the draft is untouched");
});

test("a terminal's OSC reply during a turn changes nothing", () => {
  const { h, drafts } = askAndRun();
  type(h, "hi");
  const before = drafts.length;
  h.handler.handleInput("\x1b]11;rgb:0000/0000/0000\x1b\\");
  assert.equal(drafts.length, before, "the reply is not text: no draft changed");
  type(h, "!");
  assert.deepEqual(drafts.at(-1), { text: "hi!", queued: 0 }, "nothing of it was typed");
});

test("input:turn-prompt is null before a turn", () => {
  const h = makeHarness();
  assert.equal(h.call("input:turn-prompt", 80), null);
});

test("input:turn-prompt draws the turn's prompt and the steer draft, with the caret's column", () => {
  const { h, cancel } = askAndRun();
  type(h, "draft");
  const shown = h.call("input:turn-prompt", 80) as { line: string; cursor: number };
  assert.ok(shown, "a turn runs");
  const plain = stripAnsi(shown.line);
  assert.match(plain, /❯/, "the mode's sign");
  assert.ok(plain.endsWith("draft"), `the draft follows it: ${JSON.stringify(plain)}`);
  assert.equal(shown.cursor, visibleLen(plain), "the caret sits at the end");

  h.handler.handleInput("\x1b[D");
  h.handler.handleInput("\x1b[D");
  const moved = h.call("input:turn-prompt", 80) as { line: string; cursor: number };
  const movedPlain = stripAnsi(moved.line);
  assert.equal(moved.cursor, visibleLen(movedPlain.slice(0, -2)), "two columns back");

  cancel();
  h.handler.handleProcessingDone();
  assert.equal(h.call("input:turn-prompt", 80), null, "no turn runs now");
});

test("input:turn-prompt keeps a long draft on the line, the caret in view", () => {
  const { h } = askAndRun();
  const draft = "abcdefghij".repeat(6); // 60 letters
  type(h, draft);
  const shown = h.call("input:turn-prompt", 30) as { line: string; cursor: number };
  const plain = stripAnsi(shown.line);
  assert.ok(visibleLen(plain) <= 29, `the line fits: ${visibleLen(plain)} columns`);
  assert.ok(plain.startsWith("● ❯ …"), `cut on the left: ${JSON.stringify(plain)}`);
  assert.ok(plain.endsWith("abcdefghij"), "the draft's end shows, the caret's side");
  assert.equal(shown.cursor, visibleLen(plain), "the caret is at the end");

  h.handler.handleInput("\x01");
  const start = h.call("input:turn-prompt", 30) as { line: string; cursor: number };
  const startPlain = stripAnsi(start.line);
  assert.ok(visibleLen(startPlain) <= 29, `the line still fits: ${visibleLen(startPlain)}`);
  assert.ok(startPlain.startsWith("● ❯ abcdefghij"), `the draft's start shows: ${JSON.stringify(startPlain)}`);
  assert.ok(startPlain.endsWith("…"), "cut on the right");
  assert.equal(startPlain.slice(0, start.cursor), "● ❯ ", "the caret is before the draft");
});

test("a mode with a colour of its own asks in it; a mode without one keeps its key's colour", () => {
  const orange = "\x1b[38;5;208m";
  const queries: Array<{ id: string; promptIcon: string; color: string }> = [];
  const h = makeHarness({ aliases: ["#"], mode: { color: orange } });
  h.bus.on("input-mode:query", (e) => queries.push(e));
  h.handler.handleInput("#");
  assert.ok(h.screen.join("").includes(`${orange}\x1b[1m# `), "the alias's sign in the mode's colour");
  h.handler.handleInput("hi");
  h.handler.handleInput("\r");
  assert.deepEqual(queries, [{ id: "agent", promptIcon: "#", color: orange }]);

  // The turn ends and the mode opens again: still its colour.
  h.screen.length = 0;
  h.handler.handleProcessingDone();
  assert.ok(h.screen.join("").includes(`${orange}\x1b[1m# `));

  // The pinned line of the turn it asked wears it too.
  const turn = { active: false };
  const t = makeHarness({ agentActive: () => turn.active, mode: { color: orange } });
  t.handler.handleInput(">");
  t.handler.handleInput("hi");
  t.handler.handleInput("\r");
  turn.active = true;
  t.handler.handleInput("draft");
  const line = (t.call("input:turn-prompt", 80) as { line: string }).line;
  assert.ok(line.includes(`${orange}\x1b[1m❯ `), "the turn's sign in the mode's colour");
  assert.ok(line.includes(`${orange}draft\x1b[0m`), "and the steer draft after it, in the same colour");

  // No colour set: the key's own, as before.
  const plain = makeHarness({ aliases: ["#"] });
  const plainQueries: typeof queries = [];
  plain.bus.on("input-mode:query", (e) => plainQueries.push(e));
  plain.handler.handleInput("#");
  plain.handler.handleInput("hi");
  plain.handler.handleInput("\r");
  assert.deepEqual(plainQueries, [{ id: "agent", promptIcon: "#", color: "\x1b[35m" }]);
});

test("the menu under a mode's prompt highlights its selected row in the mode's colour", () => {
  const orange = "\x1b[38;5;208m";
  const h = makeHarness({ mode: { color: orange } });
  withPickChoices(h);
  h.handler.handleInput(">");
  h.handler.handleInput("/pick");
  // Enter with choices and no argument opens them as a menu (it runs nothing).
  h.handler.handleInput("\r");
  const drawn = h.screen.join("");
  assert.ok(drawn.includes(`\x1b[7m ${orange}`), "the selected row in the mode's colour");
  assert.ok(!drawn.includes(`\x1b[7m \x1b[36m`), "not the palette's accent");
});

// ── /<key>: the slash command of a key ───────────────────────────

/** > plus a second mode on "?", whose submits are tagged. */
function keyHarness() {
  const h = makeHarness();
  h.bus.emit("input-mode:register", {
    id: "explain",
    trigger: "?",
    label: "explain",
    promptIcon: "?",
    indicator: "○",
    onSubmit(query, b) { b.emit("agent:submit", { query: `explain:${query}` }); },
    returnToSelf: false,
  });
  return h;
}

test("/ and a key switches to that mode, as typing the key into an empty prompt does", () => {
  const h = keyHarness();
  h.handler.handleInput(">");
  h.screen.length = 0;
  type(h, "/?");                       // "/" is no trigger: the mode keeps it
  const before = h.screen.length;
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [], "a mode's command is not run");
  const drawn = h.screen.slice(before).join("");
  assert.match(drawn, /\x1b\[33m\x1b\[1m\? /, "the ? prompt now, in ?'s yellow");
  assert.doesNotMatch(drawn, /❯/);

  type(h, "why");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["explain:why"], "typed into the ? mode");
  assert.ok(!readFileSync(HISTORY_FILE, "utf-8").split("\n").includes("/?"), "not kept as a command to repeat");
});

test("/ and the key of the mode that is open empties the input and stays there", () => {
  const h = keyHarness();
  h.handler.handleInput("?");
  type(h, "/?");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, []);
  type(h, "q");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["explain:q"], "an empty input, still the ? mode");
});

test("/ and a key with an argument runs that key's command; a /x that is no key goes on as before", () => {
  const h = keyHarness();
  h.handler.handleInput(">");
  type(h, "/? print");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/?", args: "print" }], "the key's command, with its argument");
  assert.deepEqual(h.submitted, []);

  const k = keyHarness();
  k.handler.handleInput(">");
  type(k, "/x");
  k.handler.handleInput("\r");
  assert.deepEqual(k.commands, [{ name: "/x", args: "" }], "no mode has /x: a command as before");
  assert.deepEqual(k.submitted, []);
});

// ── input-mode:shown: the mode the window title names ────────────

/** Collect the modes input-mode:shown says are on screen. */
function shownModes(h: Harness): Array<{ sign: string; label?: string } | null> {
  const shown: Array<{ sign: string; label?: string } | null> = [];
  h.bus.on("input-mode:shown", ({ mode }) => shown.push(mode));
  return shown;
}

/** > (label "agent") plus the ? mode, labelled `label`. */
function titledHarness(label = "explain"): Harness {
  const h = makeHarness();
  h.bus.emit("input-mode:register", {
    id: "explain",
    trigger: "?",
    label,
    promptIcon: "?",
    indicator: "○",
    onSubmit(query, b) { b.emit("agent:submit", { query: `explain:${query}` }); },
    returnToSelf: false,
  });
  return h;
}

test("opening a mode says which one is shown; leaving it, that none is", () => {
  const h = titledHarness();
  const shown = shownModes(h);
  h.handler.handleInput("?");
  assert.deepEqual(shown, [{ sign: "?", label: "explain" }]);

  h.handler.handleInput("\x7f");         // Backspace on its empty input leaves the mode
  assert.deepEqual(shown, [{ sign: "?", label: "explain" }, null]);
});

test("the name a mode has without one of its own is not said; > keeps its own name", () => {
  const h = titledHarness("agent ?");
  const shown = shownModes(h);
  h.handler.handleInput("?");
  assert.deepEqual(shown, [{ sign: "?" }], "\"agent ?\" is the default name: the sign says it");

  h.handler.handleInput("\x03");         // Ctrl-C leaves ? too
  h.handler.handleInput(">");
  assert.deepEqual(shown, [{ sign: "?" }, null, { sign: "❯", label: "agent" }]);
});

test("typing another mode's key on the empty input says the new mode", () => {
  const h = titledHarness();
  const shown = shownModes(h);
  h.handler.handleInput(">");
  h.handler.handleInput("?");            // the first key of an empty mode input switches
  assert.deepEqual(shown, [{ sign: "❯", label: "agent" }, { sign: "?", label: "explain" }]);
});

test("a query keeps its mode shown while its turn runs; the mode back after it, unchanged", () => {
  const h = makeHarness({ mode: { returnToSelf: true } });
  const shown = shownModes(h);
  h.handler.handleInput(">");
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["hi"]);
  assert.deepEqual(shown, [{ sign: "❯", label: "agent" }], "no null between the submit and the turn's end");

  assert.equal(h.handler.handleProcessingDone(), true);
  assert.deepEqual(shown, [{ sign: "❯", label: "agent" }], "the prompt that comes back is the same one");
});

test("a mode that does not come back after its answer ends with none shown", () => {
  const cases: Array<[string, Partial<InputModeConfig>]> = [
    ["returnToSelf: false", { returnToSelf: false }],
    ["leaveAfterAnswer", { returnToSelf: true, leaveAfterAnswer: () => true }],
  ];
  for (const [name, mode] of cases) {
    const h = makeHarness({ mode });
    const shown = shownModes(h);
    h.handler.handleInput(">");
    type(h, "hi");
    h.handler.handleInput("\r");
    assert.deepEqual(shown, [{ sign: "❯", label: "agent" }], `${name}: its turn still shows the mode`);
    assert.equal(h.handler.handleProcessingDone(), false, name);
    assert.deepEqual(shown, [{ sign: "❯", label: "agent" }, null], name);
  }
});

test("the same mode shown twice is said once", () => {
  const h = makeHarness({ mode: { returnToSelf: true } });
  const shown = shownModes(h);
  h.handler.handleInput(">");
  type(h, "hi");
  h.handler.handleInput("\r");
  assert.equal(h.handler.handleProcessingDone(), true, "the mode comes back after the answer");
  type(h, "/help\r");                   // a command returns to the mode it ran in
  assert.deepEqual(h.commands, [{ name: "/help", args: "" }]);
  assert.deepEqual(shown, [{ sign: "❯", label: "agent" }]);
});

// ── The Esc quest tree (a backend that answers agent:get-quests) ──

/** A quest of agent:get-quests, with the defaults filled in. */
function qi(partial: Partial<QuestInfo> & { id: string }): QuestInfo {
  return { parentId: null, forkPromptId: null, prompts: [], active: false, ...partial };
}

/** main with two prompts; a side under the second; a nested side under the
 *  side's prompt, active. The path main → s1 → s2 is expanded. Rows:
 *  main(0), first(1), second(2), ◇ s1(3), side question(4), ◇ s2(5),
 *  nested one(6), nested two(7, here). */
const nestedQuests = (): QuestInfo[] => [
  qi({ id: "main", prompts: [{ id: "m1", text: "first" }, { id: "m2", text: "second" }] }),
  qi({ id: "s1", parentId: "main", forkPromptId: "m2", prompts: [{ id: "a1", text: "side question" }] }),
  qi({ id: "s2", parentId: "s1", forkPromptId: "a1", active: true, prompts: [{ id: "b1", text: "nested one" }, { id: "b2", text: "nested two" }] }),
];

/** A mode whose backend answers agent:get-quests with `quests` and records
 *  starts, switches and rewinds. The hooks emit agent:quest-switched at
 *  once, as ash does when it is not busy. */
function questHarness(quests: () => QuestInfo[] | undefined) {
  const starts: string[] = [];
  const switches: Array<{ id: string; summary?: boolean }> = [];
  const rewound: string[] = [];
  const infos: string[] = [];
  let switched: (id: string) => void = () => {};
  const h = makeHarness({
    escapeIsPrefix: false,
    mode: {
      quests,
      questStart: (id: string) => { starts.push(id); switched("side-new"); return true; },
      questSwitch: (id: string, summary?: boolean) => {
        switches.push(summary ? { id, summary: true } : { id });
        switched(id);
        return true;
      },
      rewind: (id: string) => { rewound.push(id); return true; },
    },
  });
  switched = (id) => h.bus.emit("agent:quest-switched", { id });
  h.bus.on("ui:info", (e) => infos.push(e.message));
  return { h, starts, switches, rewound, infos };
}

/** The drawn screen as plain text (ANSI dropped). */
function plainScreen(h: Harness): string {
  return h.screen.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[78]/g, "");
}

/** The "where you are now" lines printed above the prompt after a start or switch. */
function printedInfos(h: Harness): string[] {
  return plainScreen(h).match(/\((?:sidequest from: |sidequest: |back on )[^)]*\)/g) ?? [];
}

/** The last drawn line holding `text`, ANSI kept. */
function lastLine(h: Harness, text: string): string {
  const lines = h.screen.join("").split("\n").filter((l) => l.includes(text));
  return lines[lines.length - 1] ?? "";
}

test("Esc with quests shows the tree: main and its prompts, the selection on the row you are on", async () => {
  const { h } = questHarness(() => [
    qi({ id: "main", active: true, prompts: [{ id: "p1", text: "first question" }, { id: "p2", text: "second question" }] }),
  ]);
  h.handler.handleInput(">");
  h.screen.length = 0;
  await esc(h);
  const shown = plainScreen(h);
  assert.match(shown, /main/);
  assert.match(shown, /├─ first question/);
  assert.match(shown, /└─ second question\s+● here/, "the active quest's last prompt says where you are");
  assert.match(shown, /⏎ choose · Esc leave/);
  assert.ok(lastLine(h, "second question").includes("\x1b[7m"), "the selection starts on the here row");
});

test("a sidequest off the path is one dim row under its fork prompt: first prompt and prompt count", async () => {
  const { h } = questHarness(() => [
    qi({ id: "main", active: true, prompts: [
      { id: "m1", text: "fix the build" },
      { id: "m2", text: "add a test" },
      { id: "m3", text: "refactor the parser" },
    ] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "m2", prompts: [
      { id: "a1", text: "why is the bus synchronous?" },
      { id: "a2", text: "and what did you find?" },
    ] }),
  ]);
  h.handler.handleInput(">");
  h.screen.length = 0;
  await esc(h);
  const shown = plainScreen(h);
  assert.match(shown, /├─ fix the build/);
  assert.match(shown, /├─ add a test/);
  assert.match(shown, /│ {2}└─ ◇ why is the bus synchronous\?\s+2 prompts/, "the side sits under its fork prompt");
  assert.match(shown, /└─ refactor the parser\s+● here/);
  // The collapsed side is drawn grayer than a normal unselected row…
  const sideLine = lastLine(h, "◇ why");
  assert.ok(sideLine.includes("\x1b[90m\x1b[2m"), `a collapsed side is dimmed: ${JSON.stringify(sideLine)}`);
  assert.ok(!sideLine.includes("\x1b[7m"), "and not selected");
  const normalLine = lastLine(h, "fix the build");
  assert.ok(normalLine.includes("\x1b[90m") && !normalLine.includes("\x1b[2m"), "a normal row is not dimmed");
  // …but the selected row stays readable, dim or not.
  h.screen.length = 0;
  h.handler.handleInput("\x1b[A");       // ↑ from the here row onto the side row
  assert.ok(lastLine(h, "◇ why").includes("\x1b[7m"), "the selected side row is drawn selected");
});

test("in a nested side the path is expanded: each quest's prompts listed under it", async () => {
  const { h } = questHarness(nestedQuests);
  h.handler.handleInput(">");
  h.screen.length = 0;
  await esc(h);
  const shown = plainScreen(h);
  assert.match(shown, /├─ first/);
  assert.match(shown, /└─ second/);
  assert.match(shown, / {3}└─ ◇ sidequest/, "the side under its fork prompt");
  assert.match(shown, / {6}└─ side question/, "the side's own prompt, listed under it");
  assert.match(shown, / {9}└─ ◇ sidequest/, "the nested side under its fork prompt");
  assert.doesNotMatch(shown, /◇ side question|◇ nested one/, "an expanded side does not repeat its first prompt");
  assert.match(shown, / {12}├─ nested one/);
  assert.match(shown, / {12}└─ nested two\s+● here/, "the here row is the active quest's last prompt");
  assert.ok(!h.screen.join("").includes("\x1b[90m\x1b[2m"), "nothing on the path is dimmed");
  assert.ok(lastLine(h, "nested two").includes("\x1b[7m"), "the selection starts on the here row");
});

test("Enter on a prompt row opens a menu: both actions on the active quest's prompts, only the sidequest elsewhere", async () => {
  const { h } = questHarness(nestedQuests);
  h.handler.handleInput(">");
  await esc(h);
  h.screen.length = 0;
  h.handler.handleInput("\r");           // the selection is on the here row (b2, of the active quest)
  let shown = plainScreen(h);
  assert.match(shown, /sidequest from here/);
  assert.match(shown, /go back and edit this prompt \(forgets what came/, "both actions (the dropdown cuts long names at the terminal's width)");
  assert.match(shown, /⏎ choose · Esc back/);
  // Esc back to the tree, then up to a prompt of the ancestor side (a1).
  await esc(h);
  h.screen.length = 0;
  h.handler.handleInput("\x1b[A");
  h.handler.handleInput("\x1b[A");
  h.handler.handleInput("\x1b[A");
  h.handler.handleInput("\r");
  shown = plainScreen(h);
  assert.match(shown, /sidequest from here/);
  assert.doesNotMatch(shown, /go back and edit/, "going back is offered only on the active quest's prompts");
});

test("'sidequest from here' calls the start hook, says where you are, and stays in the mode", async () => {
  const { h, starts, infos } = questHarness(nestedQuests);
  h.handler.handleInput(">");
  await esc(h);
  h.handler.handleInput("\r");           // menu on the here row
  h.handler.handleInput("\r");           // "sidequest from here"
  assert.deepEqual(starts, ["b2"]);
  assert.deepEqual(printedInfos(h), ["(sidequest from: nested two)"], "one line above the prompt says where you are now");
  assert.deepEqual(infos, [], "not a ui:info after the prompt's text");
  // The mode stays open on an empty input: typing goes to the agent, not the shell.
  const written = h.ptyWrites.length;
  type(h, "next question");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["next question"]);
  assert.deepEqual(h.ptyWrites.slice(written).filter((w) => w !== "\x15"), [], "nothing reached the shell");
});

test("'go back and edit this prompt' rewinds and puts the prompt's text in the input", async () => {
  const { h, rewound } = questHarness(nestedQuests);
  h.handler.handleInput(">");
  await esc(h);
  h.handler.handleInput("\r");           // menu on the here row
  h.handler.handleInput("\x1b[B");       // the second item
  h.handler.handleInput("\r");
  assert.deepEqual(rewound, ["b2"]);
  type(h, " again");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["nested two again"], "the prompt's text is in the input to edit");
});

test("Enter on an ancestor quest's row offers back with a summary or leave alone", async () => {
  const { h, switches } = questHarness(nestedQuests);
  h.handler.handleInput(">");
  await esc(h);
  for (let i = 0; i < 7; i++) h.handler.handleInput("\x1b[A");   // here row (7) → main row (0)
  h.screen.length = 0;
  h.handler.handleInput("\r");
  const shown = plainScreen(h);
  assert.match(shown, /back to main with a summary/);
  assert.match(shown, /back to main, leave main alone/);
  h.handler.handleInput("\r");           // the first item: with a summary
  assert.deepEqual(switches, [{ id: "main", summary: true }]);
  assert.deepEqual(printedInfos(h), ["(back on main)"]);
  // Again, and the second item: leave main alone.
  await esc(h);
  for (let i = 0; i < 7; i++) h.handler.handleInput("\x1b[A");
  h.handler.handleInput("\r");
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\r");
  assert.deepEqual(switches, [{ id: "main", summary: true }, { id: "main" }], "no summary flag");
  assert.deepEqual(printedInfos(h), ["(back on main)", "(back on main)"]);
});

test("the back menu on an ancestor sidequest names it by its first prompt", async () => {
  const { h, switches } = questHarness(nestedQuests);
  h.handler.handleInput(">");
  await esc(h);
  for (let i = 0; i < 4; i++) h.handler.handleInput("\x1b[A");   // here row (7) → s1's row (3)
  h.screen.length = 0;
  h.handler.handleInput("\r");
  const shown = plainScreen(h);
  assert.match(shown, /back to side question with a summary/);
  assert.match(shown, /back to side question, leave side question alone/);
  h.handler.handleInput("\r");
  assert.deepEqual(switches, [{ id: "s1", summary: true }]);
});

test("Enter on another sidequest's row switches into it directly, with no menu", async () => {
  const { h, switches } = questHarness(() => [
    qi({ id: "main", active: true, prompts: [{ id: "m1", text: "first" }, { id: "m2", text: "second" }] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "m1", prompts: [{ id: "a1", text: "side one" }] }),
    qi({ id: "s2", parentId: "main", forkPromptId: "m2", prompts: [{ id: "b1", text: "side two" }] }),
  ]);
  h.handler.handleInput(">");
  await esc(h);
  // Rows: main(0), first(1), ◇ s1(2), second(3, here), ◇ s2(4). Up once onto s1's row.
  h.handler.handleInput("\x1b[A");
  h.screen.length = 0;
  h.handler.handleInput("\r");
  assert.deepEqual(switches, [{ id: "s1" }], "one Enter switches, no menu");
  assert.deepEqual(printedInfos(h), ["(sidequest: side one)"]);
  assert.doesNotMatch(plainScreen(h), /back to|sidequest from here/, "no menu opened");
});

test("Enter on the active quest's own row closes the tree and stays in the mode", async () => {
  const { h, switches } = questHarness(nestedQuests);
  h.handler.handleInput(">");
  await esc(h);
  for (let i = 0; i < 2; i++) h.handler.handleInput("\x1b[A");   // here row (7) → s2's row (5)
  h.screen.length = 0;
  h.handler.handleInput("\r");
  assert.deepEqual(switches, [], "no switch");
  assert.doesNotMatch(plainScreen(h), /├─|◇/, "the tree is closed");
  type(h, "still here");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["still here"], "the mode is still open");
});

test("Esc in a row's menu goes back to the tree; Esc in the tree leaves the mode", async () => {
  const { h } = questHarness(nestedQuests);
  h.handler.handleInput(">");
  await esc(h);
  h.handler.handleInput("\r");           // menu on the here row
  h.screen.length = 0;
  await esc(h);                          // back to the tree
  let shown = plainScreen(h);
  assert.match(shown, /├─ first/, "the tree is listed again");
  assert.doesNotMatch(shown, /sidequest from here/, "the menu is gone");
  assert.ok(lastLine(h, "nested two").includes("\x1b[7m"), "the selection is back on the row the menu opened from");
  await esc(h);                          // Esc in the tree leaves the mode
  h.handler.handleInput("x");
  assert.equal(h.ptyWrites.at(-1), "x", "back at the shell");
});

test("typing closes the tree, as it closes the flat list", async () => {
  const { h } = questHarness(nestedQuests);
  h.handler.handleInput(">");
  await esc(h);
  h.screen.length = 0;
  type(h, "x");
  assert.doesNotMatch(plainScreen(h), /├─|◇/, "the tree is gone");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["x"], "the typed text is a query, as today");
});

test("a backend without quests keeps the flat list, even with the quests hook present", async () => {
  const rewound: string[] = [];
  const points = [{ id: "a", text: "first question" }, { id: "b", text: "second question" }];
  const h = makeHarness({
    escapeIsPrefix: false,
    mode: {
      quests: () => undefined,
      rewindPoints: () => points,
      rewind: (id: string) => { rewound.push(id); return true; },
    },
  });
  h.handler.handleInput(">");
  h.screen.length = 0;
  await esc(h);
  const shown = plainScreen(h);
  assert.match(shown, /second question\s+your last prompt/, "newest first, as today");
  assert.match(shown, /first question\s+2 prompts back/);
  assert.match(shown, /go back to this prompt and edit it · Esc leave/);
  assert.doesNotMatch(shown, /◇|● here/, "no tree rows");
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\r");
  assert.deepEqual(rewound, ["a"]);
});

test("Esc on a fresh conversation (main, nothing asked) leaves at once, no tree", async () => {
  const { h } = questHarness(() => [qi({ id: "main", active: true })]);
  h.handler.handleInput(">");
  h.screen.length = 0;
  await esc(h);
  assert.doesNotMatch(plainScreen(h), /main|● here/, "no tree drawn");
  h.handler.handleInput("z");
  assert.equal(h.ptyWrites.at(-1), "z", "back at the shell");
});

test("the prompt line shows a dim `side` only while the active quest is not main", () => {
  const mainOnly = (): QuestInfo[] => [
    qi({ id: "main", active: true, prompts: [{ id: "p1", text: "q" }] }),
  ];
  const inSide = (): QuestInfo[] => [
    qi({ id: "main", prompts: [{ id: "p1", text: "q" }] }),
    qi({ id: "s1", parentId: "main", forkPromptId: "p1", active: true }),
  ];
  const onMain = makeHarness({ mode: { promptInfo: () => "ash (m1)", quests: mainOnly } });
  onMain.handler.handleInput(">");
  assert.doesNotMatch(onMain.screen.join(""), /side/, "no marker on main");

  const offMain = makeHarness({ mode: { promptInfo: () => "ash (m1)", quests: inSide } });
  offMain.handler.handleInput(">");
  assert.ok(
    offMain.screen.join("").includes("\x1b[2mside\x1b[0m ash (m1)"),
    `dim side left of the backend info: ${JSON.stringify(offMain.screen.join(""))}`,
  );

  const plainMode = makeHarness({ mode: { promptInfo: () => "ash (m1)" } });
  plainMode.handler.handleInput(">");
  assert.doesNotMatch(plainMode.screen.join(""), /side/, "no quests hook, no marker");

  // The marker is not a picker segment: ← still focuses the model.
  const picking = makeHarness({
    mode: {
      promptInfo: () => "ash (m1)",
      quests: inSide,
      picker: () => ({ cycle: () => false, cancel() {}, segments: () => [{ text: "rw", focused: false }] }),
    },
  });
  picking.handler.handleInput(">");
  picking.handler.handleInput("\x1b[D");
  const picked = picking.screen.join("");
  assert.ok(picked.includes("\x1b[7mash (m1)\x1b[27m"), "the model is still the focused choice");
  assert.ok(picked.includes("\x1b[2mside\x1b[0m"), "the marker stays a plain dim note, not a segment");
});

// ── Saved conversations (Esc on a fresh prompt, the tree's last row) ──

/** A saved conversation of agent:get-conversations, with the defaults filled in. */
function ci(partial: Partial<ConversationInfo> & { id: string }): ConversationInfo {
  return { createdAt: 0, updatedAt: Date.now(), firstPrompt: "q", prompts: 1, sidequests: 0, ...partial };
}

test("Esc on a fresh conversation lists the saved conversations, newest first; Enter resumes the pick", async () => {
  const resumed: string[] = [];
  const now = Date.now();
  const saved = [
    ci({ id: "new", updatedAt: now - 5 * 60_000, firstPrompt: "fix the build\nand the tests", prompts: 3, sidequests: 1 }),
    ci({ id: "old", updatedAt: now - 3 * 3_600_000, firstPrompt: "refactor the parser", prompts: 1, sidequests: 2 }),
  ];
  const h = makeHarness({
    escapeIsPrefix: false,
    mode: {
      quests: () => [qi({ id: "main", active: true })], // fresh: main, nothing asked yet
      conversations: () => saved,
      resumeConversation: (id: string) => { resumed.push(id); return true; },
    },
  });
  h.handler.handleInput(">");
  h.screen.length = 0;
  await esc(h);
  const shown = plainScreen(h);
  // Rows: the first prompt's first line, when, and the counts (singular for 1).
  assert.match(shown, /fix the build\s+5 min ago · 3 prompts, 1 sidequest/);
  assert.match(shown, /refactor the parser\s+3 h ago · 1 prompt, 2 sidequests/);
  assert.ok(shown.indexOf("fix the build") < shown.indexOf("refactor the parser"), "newest first");
  assert.match(shown, /⏎ resume · Esc leave/);
  assert.doesNotMatch(shown, /● here|├─/, "no tree on a fresh conversation");
  // Enter resumes the picked one (the newest, first row); the mode stays open.
  h.handler.handleInput("\r");
  assert.deepEqual(resumed, ["new"]);
  type(h, "next question");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["next question"], "the mode is still open on an empty input");
});

test("Esc on a fresh conversation with none saved leaves the mode at once", async () => {
  const h = makeHarness({
    escapeIsPrefix: false,
    mode: {
      quests: () => [qi({ id: "main", active: true })],
      conversations: () => [],
      resumeConversation: () => true,
    },
  });
  h.handler.handleInput(">");
  h.screen.length = 0;
  await esc(h);
  assert.doesNotMatch(plainScreen(h), /⏎ resume|├─|● here/, "no list, no tree");
  h.handler.handleInput("z");
  assert.equal(h.ptyWrites.at(-1), "z", "back at the shell");
});

test("Esc in the saved-conversations list leaves the mode; typing closes the list", async () => {
  const h = makeHarness({
    escapeIsPrefix: false,
    mode: {
      quests: () => [qi({ id: "main", active: true })],
      conversations: () => [ci({ id: "c1" })],
      resumeConversation: () => true,
    },
  });
  h.handler.handleInput(">");
  await esc(h);
  await esc(h);                          // Esc in the list: out of the mode
  h.handler.handleInput("z");
  assert.equal(h.ptyWrites.at(-1), "z", "back at the shell");

  // Typing closes the list, as it closes the tree, and the text is a query.
  const k = makeHarness({
    escapeIsPrefix: false,
    mode: {
      quests: () => [qi({ id: "main", active: true })],
      conversations: () => [ci({ id: "c1" })],
      resumeConversation: () => true,
    },
  });
  k.handler.handleInput(">");
  await esc(k);
  k.screen.length = 0;
  type(k, "x");
  assert.doesNotMatch(plainScreen(k), /⏎ resume/, "the list is gone");
  k.handler.handleInput("\r");
  assert.deepEqual(k.submitted, ["x"]);
});

test("the tree's last row opens the saved conversations; Esc goes back to the tree", async () => {
  const resumed: string[] = [];
  const h = makeHarness({
    escapeIsPrefix: false,
    mode: {
      quests: () => [
        qi({ id: "main", active: true, prompts: [{ id: "p1", text: "first question" }, { id: "p2", text: "second question" }] }),
      ],
      conversations: () => [ci({ id: "c1", firstPrompt: "an earlier conversation" })],
      resumeConversation: (id: string) => { resumed.push(id); return true; },
    },
  });
  h.handler.handleInput(">");
  h.screen.length = 0;
  await esc(h);
  let shown = plainScreen(h);
  assert.match(shown, /└─ second question\s+● here/);
  assert.match(shown, /earlier conversations…/, "the tree's last row");
  assert.ok(lastLine(h, "earlier conversations…").includes("\x1b[90m\x1b[2m"), "the row is drawn dim");
  // Rows: main(0), first(1), second(2, here), earlier conversations…(3).
  // Down from the here row onto the last row, Enter opens the list.
  h.handler.handleInput("\x1b[B");
  h.screen.length = 0;
  h.handler.handleInput("\r");
  shown = plainScreen(h);
  assert.match(shown, /an earlier conversation\s+just now · 1 prompt/);
  assert.match(shown, /⏎ resume · Esc back/);
  assert.doesNotMatch(shown, /● here|├─/, "the tree is not drawn under the list");
  // Esc back to the tree, on the row the list opened from.
  await esc(h);
  shown = plainScreen(h);
  assert.match(shown, /├─ first question/, "the tree is listed again");
  assert.ok(lastLine(h, "earlier conversations…").includes("\x1b[7m"), "the selection is back on that row");
  // Enter opens the list again, and Enter on its row resumes it.
  h.handler.handleInput("\r");
  h.handler.handleInput("\r");
  assert.deepEqual(resumed, ["c1"]);
});

// ── /side: the command, also typed while a turn runs ──────────────

test("/side in a mode goes through command dispatch, not to the agent", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  type(h, "/side a question");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/side", args: "a question" }]);
  assert.deepEqual(h.submitted, [], "the question is not submitted to main");
});

test("/side typed during a turn runs the command — nothing is steered or queued into main", () => {
  const { h, drafts } = askAndRun();
  const steers: string[] = [];
  h.bus.on("agent:steer", (e) => steers.push(e.text));
  type(h, "/side why is the bus synchronous?");
  h.handler.handleInput("\r");
  assert.deepEqual(steers, [], "nothing is steered into main");
  assert.deepEqual(h.commands, [{ name: "/side", args: "why is the bus synchronous?" }]);
  assert.deepEqual(drafts.at(-1), { text: "", queued: 0 }, "the draft is gone and nothing waits for the turn's end");
});

test("a bare /side during a turn runs the command with no args", () => {
  const { h, drafts } = askAndRun();
  type(h, "/side");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands, [{ name: "/side", args: "" }]);
  assert.deepEqual(drafts.at(-1), { text: "", queued: 0 });
});

test("a draft that only starts with /side is still a steer, as is a multi-line one", () => {
  const { h } = askAndRun();
  const steers: string[] = [];
  h.bus.on("agent:steer", (e) => steers.push(e.text));
  type(h, "/sideways is a word");
  h.handler.handleInput("\r");
  assert.deepEqual(steers, ["/sideways is a word"]);
  assert.deepEqual(h.commands, [], "not the /side command");
});

test("input:side-quests answers with the mode's quests — the open mode's, the running turn's, or the bus's", () => {
  const quests = [qi({ id: "main", active: true, prompts: [{ id: "p1", text: "q" }] })];
  const open = makeHarness({ mode: { quests: () => quests } });
  open.handler.handleInput(">");
  assert.deepEqual(open.call("input:side-quests"), quests, "the open mode's quests");

  // The mode is closed while its turn runs: the turn's mode answers.
  const turn = { active: false };
  const running = makeHarness({ agentActive: () => turn.active, mode: { quests: () => quests } });
  running.handler.handleInput(">");
  type(running, "question");
  running.handler.handleInput("\r");
  turn.active = true;
  assert.deepEqual(running.call("input:side-quests"), quests, "the running turn's mode's quests");

  // No mode behind the prompt: the bus is asked directly.
  const plain = makeHarness();
  plain.bus.onPipe("agent:get-quests", (acc) => ({ ...acc, quests }));
  assert.deepEqual(plain.call("input:side-quests"), quests);

  // A mode whose backend has no quests: undefined, and no bus fallback.
  const none = makeHarness({ mode: { quests: () => undefined } });
  none.handler.handleInput(">");
  none.bus.onPipe("agent:get-quests", (acc) => ({ ...acc, quests }));
  assert.equal(none.call("input:side-quests"), undefined);
});

test("Enter on a side with a panel reopens the panel while it runs, and switches into it when done", async () => {
  const switches: string[] = [];
  const panelCalls: string[] = [];
  let running = true;
  const handle = {
    questId: "s1",
    isRunning: () => running,
    show: () => { panelCalls.push("show"); },
    drop: () => { panelCalls.push("drop"); },
  };
  const h = makeHarness({
    escapeIsPrefix: false,
    define: { "side:panel-for": (id: string) => (id === "s1" ? handle : undefined) },
    mode: {
      quests: () => [
        qi({ id: "main", active: true, prompts: [{ id: "m1", text: "first" }] }),
        qi({ id: "s1", parentId: "main", forkPromptId: "m1", prompts: [{ id: "a1", text: "side one" }] }),
      ],
      questSwitch: (id: string) => { switches.push(id); return true; },
    },
  });
  h.handler.handleInput(">");
  await esc(h);
  // Rows: main(0), first(1, here), ◇ side one(2). Down onto the side's row.
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\r");
  assert.deepEqual(panelCalls, ["show"], "a running side reopens its panel");
  assert.deepEqual(switches, [], "no switch while the side runs");

  // Done and idle: Enter switches into the side and drops its panel.
  running = false;
  await esc(h);
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\r");
  assert.deepEqual(panelCalls, ["show", "drop"], "the panel is dropped on the switch");
  assert.deepEqual(switches, ["s1"]);
});

test("Enter on a sidequest without a panel keeps the plain switch path", async () => {
  const switches: string[] = [];
  const h = makeHarness({
    escapeIsPrefix: false,
    define: { "side:panel-for": () => undefined },
    mode: {
      quests: () => [
        qi({ id: "main", active: true, prompts: [{ id: "m1", text: "first" }] }),
        qi({ id: "s1", parentId: "main", forkPromptId: "m1", prompts: [{ id: "a1", text: "side one" }] }),
      ],
      questSwitch: (id: string) => { switches.push(id); return true; },
    },
  });
  h.handler.handleInput(">");
  await esc(h);
  h.handler.handleInput("\x1b[B");
  h.handler.handleInput("\r");
  assert.deepEqual(switches, ["s1"], "no panel, the switch happens as before");
});

// ── the compare prompt (>>) ──────────────────────────────────────

/** > with firstKeyOpens plus the agent-compare mode, as agent-modes registers
 *  them when >> is enabled. The compare mode's submits are tagged. */
function compareHarness(opts: {
  aliases?: string[];
  compareMode?: Partial<InputModeConfig>;
  agentMode?: Partial<InputModeConfig>;
  agentActive?: () => boolean;
  escapeIsPrefix?: boolean;
} = {}): Harness {
  const h = makeHarness({
    aliases: opts.aliases,
    agentActive: opts.agentActive,
    escapeIsPrefix: opts.escapeIsPrefix,
    mode: {
      firstKeyOpens: { key: ">", mode: "agent-compare" },
      ...opts.agentMode,
    },
  });
  h.bus.emit("input-mode:register", {
    id: "agent-compare",
    trigger: ">>",
    label: "compare",
    promptIcon: "❯❯",
    indicator: "○",
    onSubmit(query, b) { b.emit("agent:submit", { query: `compare:${query}` }); },
    returnToSelf: true,
    shellEscape: true,
    emptyBackspace: { mode: "agent", event: "agent:compare-end" },
    plainEscape: true,
    queueNotSteer: true,
    ...opts.compareMode,
  });
  return h;
}

test("> typed first into the empty > prompt opens >>; in >> a first > is text", () => {
  const h = compareHarness();
  h.handler.handleInput(">");
  h.handler.handleInput(">");       // first key in the empty > prompt: opens >>
  const drawn = h.screen.join("");
  assert.match(drawn, /❯❯/, "the >> prompt is drawn with the doubled sign");

  // In >>, a first > is just text.
  h.handler.handleInput(">");
  type(h, "x");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["compare:>x"], "the > became text in >>");
});

test("> as the first key is text when no compare mode is registered", () => {
  const h = makeHarness();
  h.handler.handleInput(">");
  h.handler.handleInput(">");       // no firstKeyOpens on this mode: text
  type(h, "x");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, [">x"], "the > stayed text");
});

test("only the character > opens >>, not an alias that opened the > prompt", () => {
  const h = compareHarness({ aliases: ["#"] });
  h.handler.handleInput("#");       // the alias opens the > prompt
  h.handler.handleInput("#");       // the alias character again: text, not >>
  type(h, "x");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["#x"], "the alias character is text");

  const k = compareHarness({ aliases: ["#"] });
  k.handler.handleInput("#");       // the alias opens the > prompt
  k.handler.handleInput(">");       // the character > still opens >>
  type(k, "q");
  k.handler.handleInput("\r");
  assert.deepEqual(k.submitted, ["compare:q"], "> opens >> even from an alias");
});

test("pasted > never opens >>", () => {
  const h = compareHarness();
  h.handler.handleInput(">");
  h.handler.handleInput("\x1b[200~>\x1b[201~");   // bracketed paste of >
  type(h, "x");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, [">x"], "the pasted > is text");

  // A paste whose > arrives as its own one-character chunk.
  const k = compareHarness();
  k.handler.handleInput(">");
  k.handler.handleInput("\x1b[200~");
  k.handler.handleInput(">");
  k.handler.handleInput("\x1b[201~");
  type(k, "x");
  k.handler.handleInput("\r");
  assert.deepEqual(k.submitted, [">x"], "even chunked, the pasted > is text");
});

test("> later in a text is text, in > and in >>", () => {
  const h = compareHarness();
  h.handler.handleInput(">");
  type(h, "a>b");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["a>b"], "the > mid-text is text in >");

  const k = compareHarness();
  k.handler.handleInput(">");
  k.handler.handleInput(">");       // opens >>
  type(k, "a>b");
  k.handler.handleInput("\r");
  assert.deepEqual(k.submitted, ["compare:a>b"], "the > mid-text is text in >> too");
});

test("Backspace on the empty >> prompt goes back to > and emits agent:compare-end", () => {
  const h = compareHarness();
  const ended: number[] = [];
  h.bus.on("agent:compare-end", () => ended.push(1));
  h.handler.handleInput(">");
  h.handler.handleInput(">");       // opens >>
  h.screen.length = 0;
  h.handler.handleInput("\x7f");   // Backspace on the empty >> prompt
  assert.deepEqual(ended, [1], "agent:compare-end was emitted");
  assert.match(h.screen.join(""), /❯(?!❯)/, "the > prompt is back (single sign)");
  // Typing now goes to the > mode, not the compare mode.
  type(h, "q");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["q"], "back in the > prompt");
});

test("Ctrl-C and Esc leave >> to the shell without agent:compare-end; opening >> again goes on with both", async () => {
  const h = compareHarness();
  const ended: number[] = [];
  h.bus.on("agent:compare-end", () => ended.push(1));

  // Ctrl-C leaves to the shell.
  h.handler.handleInput(">");
  h.handler.handleInput(">");
  h.handler.handleInput("\x03");
  assert.deepEqual(ended, [], "no compare-end on Ctrl-C");
  h.handler.handleInput("x");
  assert.equal(h.ptyWrites.at(-1), "x", "back at the shell");

  // Opening >> again: the comparison goes on (no compare-end was emitted).
  h.handler.handleInput("\x15");
  h.handler.handleInput(">");
  h.handler.handleInput(">");
  type(h, "q");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["compare:q"], ">> works again");

  // Esc on the empty >> prompt just leaves: no list, no tree.
  const k = compareHarness({ escapeIsPrefix: false });
  const endedK: number[] = [];
  k.bus.on("agent:compare-end", () => endedK.push(1));
  k.handler.handleInput(">");
  k.handler.handleInput(">");
  k.screen.length = 0;
  await esc(k);
  assert.deepEqual(endedK, [], "no compare-end on Esc");
  assert.doesNotMatch(k.screen.join(""), /⏎|├─|◇/, "no menu, no tree drawn");
  k.handler.handleInput("z");
  assert.equal(k.ptyWrites.at(-1), "z", "back at the shell");
});

test("another mode's key as the first key in >> switches to that mode", () => {
  const h = compareHarness();
  h.bus.emit("input-mode:register", {
    id: "explain",
    trigger: "?",
    label: "explain",
    promptIcon: "?",
    indicator: "○",
    onSubmit(query, b) { b.emit("agent:submit", { query: `explain:${query}` }); },
    returnToSelf: false,
  });
  h.handler.handleInput(">");
  h.handler.handleInput(">");       // opens >>
  h.handler.handleInput("?");       // first key in >>: switches to ?
  type(h, "why");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["explain:why"], "typed into the ? mode");
});

test("/command and !command work in >>, and the prompt comes back as >>", async () => {
  const h = compareHarness({ compareMode: { shellEscape: true } });
  h.handler.handleInput(">");
  h.handler.handleInput(">");       // opens >>

  // /command runs and the >> prompt comes back.
  type(h, "/help");
  h.handler.handleInput("\r");
  assert.deepEqual(h.commands.map((c) => c.name), ["/help"]);
  assert.match(h.screen.join(""), /❯❯/, "the >> prompt is back after the command");

  // !command runs at the shell and >> comes back.
  type(h, "!ls");
  h.handler.handleInput("\r");
  assert.equal(h.ptyWrites.at(-1), "ls\r", "the command went to the shell");
  commandDone(h, "ls");
  h.bus.emit("shell:prompt-ready", {});
  await new Promise((r) => setTimeout(r, 80));
  assert.match(h.screen.join(""), /❯❯/, "the >> prompt is back after !command");
  type(h, "q");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["compare:q"], "still the compare mode");
});

test("text typed while both agents work waits as the next question, not a steer", () => {
  const turn = { active: false };
  const h = compareHarness({ agentActive: () => turn.active });
  const steers: string[] = [];
  h.bus.on("agent:steer", (e) => steers.push(e.text));
  const drafts: Array<{ text: string; queued: number }> = [];
  h.bus.on("input:steer-draft", (e) => drafts.push(e));

  h.handler.handleInput(">");
  h.handler.handleInput(">");       // opens >>
  type(h, "first");
  h.handler.handleInput("\r");
  assert.deepEqual(h.submitted, ["compare:first"]);
  turn.active = true;

  // Typing during the turn: Enter queues, nothing is steered.
  type(h, "second");
  h.handler.handleInput("\r");
  assert.deepEqual(steers, [], "nothing steered into the running turn");
  assert.deepEqual(drafts.at(-1), { text: "", queued: 1 }, "it waits as the next question");

  // The turn ends: the queued question is asked in >>.
  turn.active = false;
  assert.equal(h.handler.handleProcessingDone(), true, "the >> prompt opens again");
  assert.deepEqual(h.submitted, ["compare:first", "compare:second"], "asked as the next question for both");
});

test("the prompt names both models and the sign twice; the window title follows", () => {
  const h = compareHarness({
    compareMode: { promptInfo: () => "ash (mistral/deepseek + strata/qwen)" },
  });
  const shown: Array<{ sign: string; label?: string } | null> = [];
  h.bus.on("input-mode:shown", ({ mode }) => shown.push(mode));

  h.handler.handleInput(">");
  h.handler.handleInput(">");
  const drawn = h.screen.join("");
  assert.match(drawn, /ash \(mistral\/deepseek \+ strata\/qwen\)/, "both models in the prompt");
  assert.match(drawn, /❯❯/, "the sign twice");
  assert.deepEqual(shown.at(-1), { sign: "❯❯", label: "compare" }, "the window title sign follows");
});
