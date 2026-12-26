/** The shell prompt's own commands: /new and its aliases. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AGENT_SH_HOME = mkdtempSync(join(tmpdir(), "agent-sh-shell-commands-"));

const { createCore } = await import("../../src/core/index.js");
const { default: activateSlashCommands } = await import("../../src/extensions/slash-commands/index.js");
const { registerShellCommands } = await import("../../src/shell/shell-commands.js");
const { InputHandler } = await import("../../src/shell/input-handler.js");
const { TuiInputView } = await import("../../src/shell/tui-input-view.js");
type AppConfig = import("../../src/core/types.js").AppConfig;
type InputModeConfig = import("../../src/shell/host-types.js").InputModeConfig;

function setup(mode: Partial<InputModeConfig> = {}) {
  const core = createCore({} as AppConfig);
  const { bus } = core;
  const ctx = core.extensionContext({ quit: () => {} });
  activateSlashCommands(ctx);
  const ptyWrites: string[] = [];
  const handler = new InputHandler({
    ctx: {
      isForegroundBusy: () => false,
      getCwd: () => "/tmp",
      isAgentActive: () => false,
      writeToPty: (data) => { ptyWrites.push(data); },
      onCommandEntered: () => {},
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
  registerShellCommands({ bus, call: ctx.call });
  const infos: string[] = [];
  const errors: string[] = [];
  const resets: string[] = [];
  bus.on("ui:info", ({ message }) => infos.push(message));
  bus.on("ui:error", ({ message }) => errors.push(message));
  bus.on("agent:reset-session", () => resets.push("reset"));
  /** Type `text` and Enter. */
  const enter = (text: string) => { handler.handleInput(text); handler.handleInput("\r"); };
  return { bus, handler, ptyWrites, infos, errors, resets, enter };
}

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
