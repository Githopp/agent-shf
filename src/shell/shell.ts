import * as fs from "fs";
import * as os from "os";
import * as pty from "node-pty";
import type { EventBus } from "../core/event-bus.js";
import { InputHandler, type InputContext } from "./input-handler.js";
import { OutputParser } from "./output-parser.js";
import { getSettings } from "../core/settings.js";
import { clearOpost } from "../utils/tty.js";
import { findBash } from "../utils/executor.js";
import { processTerminal, surfaceFromTerminal, type Terminal } from "./terminal.js";
import { TuiInputView } from "./tui-input-view.js";
import { WindowTitle } from "./window-title.js";
import type { TurnDock } from "./turn-dock.js";
import {
  pickStrategy,
  FALLBACK_STRATEGY,
  SUPPORTED_SHELL_NAMES,
  type ShellStrategy,
} from "./strategies/index.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface ShellHandlers {
  define: (name: string, fn: (...args: any[]) => any) => void;
  call: (name: string, ...args: any[]) => any;
}

/**
 * A claim on the shell's stdout-mute state. Acquire from shell.acquire*,
 * pair with release() in a try/finally. Token-shape forces symmetry —
 * the only way to influence the gate is to hold and release a scope.
 */
export interface ShellScope {
  readonly reason: string;
  release(): void;
}

export class Shell implements InputContext {
  private ptyProcess: pty.IPty;
  private bus: EventBus;
  private handlers: ShellHandlers;
  private inputHandler: InputHandler;
  private outputParser: OutputParser;
  private terminal: Terminal;
  private title: WindowTitle;
  private inputDispose: (() => void) | null = null;
  // hardMute is unconditional (overlay compositing); softMute is overridable
  // by unmute (terminal_keys, permission UI). Gate: hard wins; otherwise
  // muted iff softMute held without an unmute.
  private hardMuteScopes = new Set<ShellScope>();
  private softMuteScopes = new Set<ShellScope>();
  private unmuteScopes = new Set<ShellScope>();
  private pendingEchoSkips = 0;
  private agentActive = false;
  private queuedCommand: string | null = null;
  private strategy: ShellStrategy;
  private tmpDir?: string;
  /** The footer a turn pins at the bottom of the screen; absent when the host
   *  renders no TUI. Commands running in the shell draw it themselves. */
  private dock?: TurnDock;

  constructor(opts: {
    bus: EventBus;
    handlers: ShellHandlers;
    onShowAgentInfo?: () => { info: string; model?: string };
    cols: number;
    rows: number;
    shell: string;
    cwd: string;
    instanceId: string;
    terminal?: Terminal;
    dock?: TurnDock;
  }) {
    this.terminal = opts.terminal ?? processTerminal();
    this.dock = opts.dock;

    // Build environment — filter out undefined values (node-pty's native
    // posix_spawnp fails if any env value is undefined)
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AGENT_SH = "1";
    // `agent-sh exit` (run inside this shell) signals this process to quit.
    env.AGENT_SH_PID = String(process.pid);

    // Spawn the user's shell with their full config (aliases, plugins, PATH,
    // completions, etc.). The core injects three invisible OSC hooks:
    //   - OSC 7: cwd tracking (required by OutputParser)
    //   - OSC 9999: prompt start marker (command boundary detection)
    //   - OSC 9998: prompt end marker (bracketed prompt capture)
    // Prompt theming is left entirely to the user's shell config. Per-shell
    // rc-file generation lives in src/shell/strategies/.
    const matched = pickStrategy(opts.shell);
    this.strategy = matched ?? FALLBACK_STRATEGY;
    const fallbackShell = findBash() ?? "/bin/sh";
    if (!matched) {
      console.warn(
        `Warning: agent-sh only supports ${SUPPORTED_SHELL_NAMES.join(", ")}. ` +
        `"${opts.shell}" may not work correctly — falling back to ${fallbackShell}.`
      );
    }
    const shellBin = matched ? opts.shell : fallbackShell;

    // Per-instance tag so nested agent-sh hooks don't cross-trigger.
    const instanceTag = `id=${opts.instanceId}`;
    const settings = getSettings();
    this.title = new WindowTitle({ enabled: settings.promptIndicator !== false });
    const spawnConfig = this.strategy.prepareSpawn({
      tmpDirRoot: os.tmpdir(),
      instanceTag,
      showIndicator: settings.promptIndicator !== false,
      userHome: env.HOME || os.homedir(),
      env,
    });
    this.tmpDir = spawnConfig.tmpDir;
    Object.assign(env, spawnConfig.envOverrides);
    const shellArgs = spawnConfig.args;

    // The PTY will become the controlling terminal for the child shell;
    // suspend the host terminal's input around spawn to avoid TTY contention
    // on macOS. Headless terminals make this a no-op.
    const suspended = this.terminal.suspendInput?.();

    this.ptyProcess = pty.spawn(shellBin, shellArgs, {
      name: "xterm-256color",
      cols: opts.cols,
      rows: opts.rows,
      cwd: opts.cwd,
      env,
    });

    suspended?.resume();

    clearOpost();

    this.bus = opts.bus;
    this.handlers = opts.handlers;
    this.outputParser = new OutputParser(opts.bus, opts.cwd, instanceTag, {
      cleanOutput: this.strategy.cleanOutput?.bind(this.strategy),
    });

    // Ensure temp dir cleanup on abnormal exit (SIGKILL won't fire this,
    // but it covers uncaught exceptions and normal process.exit paths)
    if (this.tmpDir) {
      const dir = this.tmpDir;
      process.on("exit", () => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      });
    }

    this.inputHandler = new InputHandler({
      ctx: this,
      bus: opts.bus,
      handlers: opts.handlers,
      onShowAgentInfo: opts.onShowAgentInfo ?? (() => ({ info: "" })),
      view: new TuiInputView(surfaceFromTerminal(this.terminal)),
    });

    this.setupOutput();
    this.setupInput();
    this.setupAgentLifecycle();

    // Allow extensions to inject raw keystrokes into the PTY
    this.bus.on("shell:pty-write", ({ data }) => {
      this.ptyProcess.write(data);
    });

    // A command suggestion is typed into the shell prompt when the turn ends.
    this.bus.on("shell:queue-command", ({ command }) => {
      this.queuedCommand = command.trim() ? command.replace(/\n/g, " ") : null;
    });

    // Allow extensions to resize the PTY (sends SIGWINCH to child)
    this.bus.on("shell:pty-resize", ({ cols, rows }) => {
      this.ptyProcess.resize(cols, rows);
    });

    this.bus.on("shell:host-write", ({ data }) => {
      this.terminal.write(data);
    });

    // Compat shims for the bus-event API. shell:stdout-hold maps to hard
    // mute so terminal_keys' stdout-show can't paint through the overlay.
    let holdRefcount = 0;
    let holdScope: ShellScope | null = null;
    this.bus.on("shell:stdout-hold", () => {
      if (holdRefcount === 0) holdScope = this.acquireHardMute("bus:stdout-hold");
      holdRefcount++;
    });
    this.bus.on("shell:stdout-release", () => {
      if (holdRefcount === 0) return;
      holdRefcount--;
      if (holdRefcount === 0) { holdScope?.release(); holdScope = null; }
    });

    let showRefcount = 0;
    let showScope: ShellScope | null = null;
    this.bus.on("shell:stdout-show", () => {
      if (showRefcount === 0) showScope = this.acquireUnmute("bus:stdout-show");
      showRefcount++;
    });
    this.bus.on("shell:stdout-hide", () => {
      if (showRefcount === 0) return;
      showRefcount--;
      if (showRefcount === 0) { showScope?.release(); showScope = null; }
    });
  }

  // ── Scope-based gating ─────────────────────────────────────

  /** Compositing-layer claim — overrides any unmute. */
  acquireHardMute(reason: string): ShellScope {
    const scope: ShellScope = {
      reason,
      release: () => { this.hardMuteScopes.delete(scope); },
    };
    this.hardMuteScopes.add(scope);
    return scope;
  }

  /** Agent-turn / exec-style mute — overridable by unmute. */
  acquireMute(reason: string): ShellScope {
    const scope: ShellScope = {
      reason,
      release: () => { this.softMuteScopes.delete(scope); },
    };
    this.softMuteScopes.add(scope);
    return scope;
  }

  /** Force visible while held; overrides soft mutes only. */
  acquireUnmute(reason: string): ShellScope {
    const scope: ShellScope = {
      reason,
      release: () => { this.unmuteScopes.delete(scope); },
    };
    this.unmuteScopes.add(scope);
    return scope;
  }

  /** Swallow the next \n-terminated chunk from PTY (one per call). */
  skipNextLine(): void { this.pendingEchoSkips++; }

  private isHostMuted(): boolean {
    if (this.hardMuteScopes.size > 0) return true;
    return this.softMuteScopes.size > 0 && this.unmuteScopes.size === 0;
  }

  // ── InputContext implementation (delegates to OutputParser) ──

  isForegroundBusy(): boolean {
    return this.outputParser.isForegroundBusy();
  }

  getCwd(): string {
    return this.outputParser.getCwd();
  }

  isAgentActive(): boolean {
    return this.agentActive;
  }

  writeToPty(data: string): void {
    this.ptyProcess.write(data);
  }

  /**
   * Ask the shell to redraw its own prompt in place. The escape sequence is
   * defined per-strategy and bound in the generated rc file (zsh: ZLE widget,
   * bash: readline redraw-current-line). When the strategy returns null we
   * skip the in-place redraw and let freshPrompt do a heavy redraw instead.
   */
  redrawPrompt(): void {
    const result = this.bus.emitPipe("shell:redraw-prompt", {
      cwd: this.outputParser.getCwd(),
      kind: "redraw",
      handled: false,
    });
    if (result.handled) return;
    const escape = this.strategy.redrawEscape();
    if (escape) this.ptyProcess.write(escape);
  }

  /**
   * Heavy redraw: send \n to PTY to trigger a full precmd → prompt cycle.
   * Use this after agent responses where stdout has moved far from where
   * zle expects the cursor. The blank line is acceptable as a separator.
   *
   * Routed through shell:redraw-prompt pipe so extensions (e.g. overlay)
   * can suppress it by setting `handled: true`.
   */
  escapeIsPrefix(): boolean {
    return this.strategy.name !== "fish";
  }

  freshPrompt(): boolean {
    const result = this.bus.emitPipe("shell:redraw-prompt", {
      cwd: this.outputParser.getCwd(),
      kind: "fresh",
      handled: false,
    });
    if (!result.handled) {
      this.ptyProcess.write("\n");
      return true;
    }
    return false;
  }

  onCommandEntered(command: string, cwd: string): void {
    this.outputParser.onCommandEntered(command, cwd);
  }

  onLineCancelled(): void {
    this.outputParser.onLineCancelled();
  }

  // ── PTY I/O wiring ─────────────────────────────────────────

  private setupOutput(): void {
    this.ptyProcess.onData((data: string) => {
      this.bus.emit("shell:pty-data", { raw: data });
      this.outputParser.processData(data);

      // The title pass runs even while muted so the shell's latest title is
      // remembered for the next prompt; nothing is written then, as before.
      const rendered = this.title.rewrite(data);
      if (this.isHostMuted()) return;

      if (this.pendingEchoSkips > 0) {
        const nlIdx = rendered.indexOf("\n");
        if (nlIdx === -1) return;
        this.pendingEchoSkips--;
        const rest = rendered.slice(nlIdx + 1);
        if (rest) this.terminal.write(rest);
        return;
      }

      this.terminal.write(rendered);
    });
  }

  private setupInput(): void {
    this.inputDispose = this.terminal.onInput((str) => {
      this.inputHandler.handleInput(str);
    });
  }

  /**
   * shell:on-processing-done splits into unconditional state cleanup
   * (release agent-turn scope) and an advisable redraw (freshPrompt).
   * RemoteSession suppresses the redraw, never the cleanup, so soft-mute
   * can't leak past the end of a turn even when overlays are involved.
   */
  private setupAgentLifecycle(): void {
    let agentTurnScope: ShellScope | null = null;

    this.handlers.define("shell:on-processing-start", () => {
      this.agentActive = true;
      agentTurnScope = this.acquireMute("agent-turn");
      // Written straight to the terminal: the mute gates PTY output, not the
      // title, so the sign appears the moment the turn starts.
      const sign = this.title.setBusy(true);
      if (sign) this.terminal.write(sign);
    });

    this.handlers.define("shell:on-processing-redraw", () => {
      if (this.queuedCommand) {
        const command = this.queuedCommand;
        this.queuedCommand = null;
        // In a mode that opens again, the command waits in its line as
        // `!command`: Enter runs it there, and the mode stays open.
        if (this.inputHandler.handleProcessingDone(`!${command}`)) return;
        // Elsewhere the command goes to the shell: newline first, which
        // redraws the shell prompt, then the command fills the line so the
        // user only has to review it and press Enter.
        this.ptyProcess.write("\n" + command);
        return;
      }
      if (!this.inputHandler.handleProcessingDone()) {
        if (this.freshPrompt()) this.skipNextLine();
      }
    });

    this.handlers.define("shell:on-processing-done", () => {
      this.agentActive = false;
      agentTurnScope?.release();
      agentTurnScope = null;
      const sign = this.title.setBusy(false);
      if (sign) this.terminal.write(sign);
      this.handlers.call("shell:on-processing-redraw");
    });

    // The agent mode the user sees, for the window title. Written straight to
    // the terminal as the busy sign is: the shell's output may be muted.
    this.bus.on("input-mode:shown", ({ mode }) => {
      const seq = this.title.setMode(mode);
      if (seq) this.terminal.write(seq);
    });

    this.bus.on("agent:processing-start", () => {
      this.handlers.call("shell:on-processing-start");
    });

    this.bus.on("agent:processing-done", () => {
      this.handlers.call("shell:on-processing-done");
    });

    this.bus.onPipeAsync("shell:exec-request", async (payload) => {
      // The command's own output is about to draw on the screen: the footer
      // goes first, or it would sit in the middle of that output.
      this.dock?.suspend();
      const visible = this.acquireUnmute("exec-request");
      this.skipNextLine();
      this.terminal.write("\r\n");
      this.bus.emit("shell:agent-exec-start", {});

      try {
        const output = await new Promise<{ output: string; cwd: string; exitCode: number | null }>((resolve, reject) => {
          const timeout = setTimeout(() => {
            this.bus.off("shell:command-done", handler);
            this.ptyProcess.write("\x03");
            reject(new Error("Shell exec timed out after 30s"));
          }, 30_000);

          const handler = (e: { command: string; output: string; cwd: string; exitCode: number | null }) => {
            clearTimeout(timeout);
            this.bus.off("shell:command-done", handler);
            resolve({ output: e.output, cwd: e.cwd, exitCode: e.exitCode });
          };
          this.bus.on("shell:command-done", handler);

          this.outputParser.onCommandEntered(payload.command, this.outputParser.getCwd());
          // Collapse literal newlines to spaces so the PTY receives a single-line
          // command. Multi-line commands (e.g. git commit -m "...\n...") would
          // cause the shell to execute prematurely, producing garbled output from
          // syntax highlighting plugins (zsh syntax highlighting, etc).
          const oneLine = payload.command.replace(/\n/g, " ");
          this.ptyProcess.write(oneLine + "\r");
        });

        return { ...payload, output: output.output, cwd: output.cwd, exitCode: output.exitCode, done: true };
      } finally {
        visible.release();
        this.dock?.resume();
        this.bus.emit("shell:agent-exec-done", {});
      }
    });
  }

  // ── Public API (used by index.ts) ──

  /** Temp directory used for shell config and sockets. */
  getTmpDir(): string | undefined {
    return this.tmpDir;
  }

  resize(cols: number, rows: number): void {
    this.ptyProcess.resize(cols, rows);
  }

  onExit(callback: (e: { exitCode: number; signal?: number }) => void): void {
    this.ptyProcess.onExit(callback);
  }

  kill(): void {
    this.inputDispose?.();
    this.inputDispose = null;
    this.ptyProcess.kill();
    if (this.tmpDir) {
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
    }
  }
}
