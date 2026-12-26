/** The shell prompt's own commands: /new and its aliases, /system-prompt, /prompt. */
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "agent-sh-shell-commands-"));
process.env.AGENT_SH_HOME = HOME;

const { createCore, createSettingsService } = await import("../../src/core/index.js");
const { default: activateSlashCommands } = await import("../../src/extensions/slash-commands/index.js");
const { registerShellCommands } = await import("../../src/shell/shell-commands.js");
const { editorCommand } = await import("../../src/shell/edit-file.js");
const { InputHandler } = await import("../../src/shell/input-handler.js");
const { TuiInputView } = await import("../../src/shell/tui-input-view.js");
type AppConfig = import("../../src/core/types.js").AppConfig;
type InputModeConfig = import("../../src/shell/host-types.js").InputModeConfig;

function setup(mode: Partial<InputModeConfig> = {}, editor = "vim") {
  const settings = createSettingsService({ editor });
  const core = createCore({ settingsService: settings } as AppConfig);
  const { bus } = core;
  const ctx = core.extensionContext({ quit: () => {} });
  activateSlashCommands(ctx);
  const ptyWrites: string[] = [];
  let busy = false;
  const handler = new InputHandler({
    ctx: {
      isForegroundBusy: () => busy,
      getCwd: () => "/tmp",
      isAgentActive: () => false,
      writeToPty: (data) => { ptyWrites.push(data); },
      onCommandEntered: () => { busy = true; },
      redrawPrompt: () => {},
      freshPrompt: () => {},
    },
    bus,
    handlers: { define: ctx.define, call: ctx.call },
    onShowAgentInfo: () => ({ info: "" }),
    view: new TuiInputView({ write: () => {}, writeLine: () => {}, columns: 80, rows: 24, onResize: () => () => {} }),
  });
  bus.emit("input-mode:register", {
    id: "agent", trigger: ">", label: "agent", promptIcon: "❯", indicator: "●",
    onSubmit: () => {}, returnToSelf: true, shellEscape: true, ...mode,
  });
  registerShellCommands({ bus, call: ctx.call, settings });
  const infos: string[] = [];
  const errors: string[] = [];
  const resets: string[] = [];
  bus.on("ui:info", ({ message }) => infos.push(message));
  bus.on("ui:error", ({ message }) => errors.push(message));
  bus.on("agent:reset-session", () => resets.push("reset"));
  let excluded = 0;
  bus.on("shell:user-exec-exclude-next", () => { excluded++; });
  /** Type `text` and Enter. */
  const enter = (text: string) => { handler.handleInput(text); handler.handleInput("\r"); };
  /** The program at the shell prompt ends; the shell draws its prompt again. */
  const ended = async () => {
    busy = false;
    bus.emit("shell:command-done", { command: "", output: "", outputRaw: "", cwd: "/tmp", exitCode: 0 });
    bus.emit("shell:prompt-ready", {});
    await new Promise((resolve) => setTimeout(resolve, 80));
  };
  /** What reached the shell's prompt, without the Ctrl-U that opens a mode. */
  const ran = () => ptyWrites.filter((data) => data !== "\x15");
  /** The rows a menu offers after `buffer`. */
  const menu = (buffer: string) => {
    const space = buffer.indexOf(" ");
    return bus.emitPipe("autocomplete:request", {
      buffer, command: buffer.slice(0, space), commandArgs: buffer.slice(space + 1), items: [],
    }).items.map((item) => item.name);
  };
  return { bus, handler, ran, ended, menu, infos, errors, resets, enter, get excluded() { return excluded; } };
}

const prompts = join(HOME, "prompts");

test("/new, /clean and /fresh start a new conversation for the mode they are typed in", () => {
  let asked = 0;
  const s = setup({ newConversation: () => { asked++; } });
  s.handler.handleInput(">");
  for (const name of ["/new", "/clean", "/fresh"]) s.enter(name);
  assert.equal(asked, 3);
  assert.deepEqual(s.resets, [], "the mode does it for its own backend");
  assert.deepEqual(s.infos, Array(3).fill("(new conversation)"));
  assert.deepEqual(s.errors, []);
});

test("/new in a mode that knows no conversations resets the active backend", () => {
  const s = setup();
  s.handler.handleInput(">");
  s.enter("/new");
  assert.deepEqual(s.resets, ["reset"]);
});

test("/system-prompt and /settings system-prompt open AGENTS.md in the editor, out of the agent's sight", () => {
  for (const command of ["/system-prompt", "/settings system-prompt"]) {
    const s = setup();
    s.handler.handleInput(">");
    s.enter(command);
    assert.deepEqual(s.ran(), [` vim ${join(HOME, "AGENTS.md")}\r`], command);
    assert.equal(s.excluded, 1);
    assert.deepEqual(s.errors, []);
  }
});

test("/prompt lists the prompt files and new; a pick, a new name or a path opens in the editor", async () => {
  mkdirSync(prompts, { recursive: true });
  writeFileSync(join(prompts, "tone.txt"), "Be warm.\n");
  const s = setup({}, "code --wait");
  assert.deepEqual(s.menu("/prompt "), ["/prompt tone.txt", "/prompt new"]);
  assert.deepEqual(s.menu("/settings prompt "), ["/settings prompt tone.txt", "/settings prompt new"]);
  // Enter takes the first match of a typed word: "prompt" is not system-prompt.
  assert.deepEqual(s.menu("/settings prompt"), ["/settings prompt", "/settings system-prompt"]);

  s.handler.handleInput(">");
  for (const command of ["/prompt tone.txt", "/settings prompt new tutor.md", "/prompt /tmp/it's here.md"]) {
    s.enter(command);
    await s.ended();
  }
  assert.deepEqual(s.ran(), [
    ` code --wait ${join(prompts, "tone.txt")}\r`,
    ` code --wait ${join(prompts, "tutor.md")}\r`,
    " code --wait '/tmp/it'\\''s here.md'\r",
  ]);
  assert.deepEqual(s.errors, []);

  s.enter("/prompt new two words");
  s.enter("/prompt new default");
  assert.equal(s.ran().length, 3);
  assert.equal(s.errors.length, 2);
});

test("the mode comes back when the editor closes, also after keys that fill a shell's line", async () => {
  const s = setup();
  s.handler.handleInput(">");
  s.enter("/system-prompt");
  // ↑ and Ctrl-R in vim, left with ZZ: no Enter ever reached the shell's line.
  for (const key of ["\x1b[A", "\x12", "Z", "Z"]) s.handler.handleInput(key);
  const shown: unknown[] = [];
  s.bus.on("input-mode:shown", ({ mode }) => shown.push(mode?.sign));
  await s.ended();
  assert.deepEqual(shown, ["❯"]);
});

test("run outside an agent prompt, /system-prompt names the command instead", () => {
  const s = setup();
  s.bus.emit("command:execute", { name: "/system-prompt", args: "" });
  assert.deepEqual(s.ran(), []);
  assert.deepEqual(s.errors, [`no agent prompt to open an editor from; run: vim ${join(HOME, "AGENTS.md")}`]);
});

test("the editor: the setting, else vim, else $VISUAL, $EDITOR, vi, nano", () => {
  const bin = mkdtempSync(join(tmpdir(), "agent-sh-bin-"));
  const add = (name: string) => { writeFileSync(join(bin, name), ""); chmodSync(join(bin, name), 0o755); };
  assert.equal(editorCommand("", { PATH: bin }), "vim", "nothing found: the shell says so");
  add("nano");
  assert.equal(editorCommand("", { PATH: bin }), "nano");
  assert.equal(editorCommand("", { PATH: bin, EDITOR: "hx" }), "hx");
  assert.equal(editorCommand("", { PATH: bin, EDITOR: "hx", VISUAL: "code --wait" }), "code --wait");
  add("vim");
  assert.equal(editorCommand("", { PATH: bin, EDITOR: "nano" }), "vim");
  assert.equal(editorCommand(" nvim ", { PATH: bin }), "nvim");
});
