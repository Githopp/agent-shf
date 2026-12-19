/**
 * Side panels — `/side`: a question asked on the side while main keeps
 * working, answered in a floating panel over the terminal.
 *
 * The command emits agent:side-start; ash runs the side on its own child
 * host (read-only) and agent:side-started hands over that host's bus. A
 * second tui-renderer attached to that bus draws the side's answer into the
 * panel — the same markdown, tool-line and spinner pipeline main uses.
 * Every start carries its own requestId, echoed by agent:side-started (with
 * the question as `text`) and by agent:side-start-failed: the panel binds by
 * that id, never by question text, so two starts with the same question each
 * get their own panel, and a start that fails shows its error in the panel
 * that asked for it.
 *
 * One panel per side. While a panel is visible it owns the screen and the
 * input: main's compositor streams are redirected to a buffer and replayed
 * when the panel closes, the turn dock is suspended for the hold, and a turn
 * that ends behind the panel defers its prompt redraw to the close — so main
 * keeps working and its output appears afterwards.
 *
 * The panel's input line sends follow-ups (agent:side-ask); Enter while the
 * side still answers says so in the panel instead of sending; Ctrl-C cancels
 * the side (agent:side-cancel); Esc hides the panel — the side keeps running
 * and the panel keeps its content. The Esc tree reopens a side's panel
 * (input-handler asks through `side:panel-for`), or switches into a finished
 * side and drops its panel. A panel whose quest left the tree — a rewind, a
 * new conversation — is closed and released (sweep, also on a timer).
 */
import "../agent/events.js"; // agent:side-* events
import "../extensions/slash-commands/events.js"; // command:register
import "./events.js"; // input:intercept, compositor:write, shell:pty-data
import type { ExtensionContext } from "./host-types.js";
import type { EventBus } from "../core/event-bus.js";
import type { QuestInfo } from "../agent/quests.js";
import type { RenderSurface } from "../utils/compositor.js";
import { DefaultCompositor, nullSurface } from "../utils/compositor.js";
import { HandlerRegistry } from "../utils/handler-registry.js";
import { TerminalBuffer } from "../utils/terminal-buffer.js";
import { palette as p } from "../utils/palette.js";
import { shortPromptText } from "./quest-tree.js";
import activateTuiRenderer from "./tui-renderer.js";
import type { TurnDock } from "./turn-dock.js";

/** The panel API this module needs — the real FloatingPanel, or a fake in tests. */
export interface PanelLike {
  open(): void;
  hide(): void;
  show(): void;
  reset(): void;
  readonly visible: boolean;
  setTitle(title: string): void;
  setFooter(footer: string): void;
  appendLine(line: string): void;
  appendText(text: string): void;
  updateLastLine(fn: (line: string) => string): void;
  popLastLine(): void;
  computeGeometry(): { contentW: number; contentH: number };
  readonly handlers: HandlerRegistry;
}

/** A side's panel as the Esc tree sees it (input-handler calls these). */
export interface SidePanelHandle {
  /** The quest id of the side this panel shows. */
  readonly questId: string;
  /** Whether the side's answer is running now (ash's own mark when it answers). */
  isRunning(): boolean;
  /** Open the panel again with its content. */
  show(): void;
  /** Close the panel and release it; the side stays in the tree. */
  drop(): void;
}

export interface SidePanelsOptions {
  /** Panel factory — the real FloatingPanel by default, a fake in tests. */
  createPanel?: (prefix: string) => PanelLike;
}

export interface SidePanels {
  /** The panel of the side `questId`, when it has one. */
  panelFor(questId: string): SidePanelHandle | undefined;
  /** Close and release the panels of sides whose quest left the tree. */
  sweep(): void;
}

interface SidePanel {
  panel: PanelLike;
  prefix: string;
  /** The side's quest id once agent:side-started bound it; null while the
   *  panel waits for its question (a bare /side). */
  questId: string | null;
  /** The question this panel asked — typed in the panel for a bare /side. */
  question: string;
  /** The requestId of this panel's in-flight agent:side-start; null when no
   *  start of this panel is waiting for its answer event. */
  requestId: string | null;
  /** agent:side-start was emitted for this panel; neither agent:side-started
   *  nor agent:side-start-failed has arrived. */
  starting: boolean;
  /** The panel has been opened once — a hidden one stays hidden when its
   *  side-started arrives; the tree reopens it. */
  opened: boolean;
  /** The side's answer is running (locally tracked; isRunning asks ash first). */
  running: boolean;
  dropped: boolean;
  /** The panel surface the side's renderer draws into; detached on drop. */
  surface: RenderSurface & { detach(): void };
  handle: SidePanelHandle;
}

/** The panel's trigger: a kitty-protocol shape with a key code no terminal
 *  has — the panel is opened by /side and the tree, never by a key. */
const SIDE_TRIGGER = "\x1b[999;999u";

/** Ctrl-C as it arrives: the legacy byte, or the kitty / modifyOtherKeys forms. */
function isCtrlC(data: string): boolean {
  return data === "\x03" || data === "\x1b[99;5u" || data === "\x1b[27;5;99~";
}

/** A RenderSurface that draws into the panel's content, the way the overlay
 *  example adapts one: `\r` writes are the spinner line, updated in place. */
function createPanelSurface(panel: PanelLike): RenderSurface & { detach(): void } {
  let spinnerLine = false;
  let live = true;
  return {
    write(text: string): void {
      if (!live) return;
      if (text.startsWith("\r")) {
        const cleaned = text.replace(/^\r/, "").replace(/\x1b\[\d*K/g, "");
        if (cleaned.trim()) {
          if (spinnerLine) panel.updateLastLine(() => cleaned);
          else { panel.appendLine(cleaned); spinnerLine = true; }
        } else if (spinnerLine) {
          panel.popLastLine();
          spinnerLine = false;
        }
        return;
      }
      if (spinnerLine) { panel.popLastLine(); spinnerLine = false; }
      panel.appendText(text);
    },
    writeLine(line: string): void { if (live) panel.appendLine(line); },
    get columns(): number { return panel.computeGeometry().contentW; },
    get rows(): number { return panel.computeGeometry().contentH; },
    onResize(cb: (cols: number, rows: number) => void): () => void {
      const handler = () => {
        const g = panel.computeGeometry();
        cb(g.contentW, g.contentH);
      };
      process.stdout.on("resize", handler);
      return () => { process.stdout.off("resize", handler); };
    },
    detach(): void { live = false; },
  };
}

/** Attach a second tui-renderer to the side's bus, drawing into the panel.
 *  The renderer defines every handler it calls, so it gets its own registry;
 *  its compositor routes the agent and status streams to the panel surface.
 *  The query stream stays dark — the panel names each question itself — and
 *  there is no footer dock or turn prompt line on a side's bus. */
function attachSideRenderer(sideBus: EventBus, surface: RenderSurface): void {
  const registry = new HandlerRegistry();
  const compositor = new DefaultCompositor(sideBus);
  compositor.setDefault("agent", surface);
  compositor.setDefault("query", nullSurface);
  compositor.setDefault("status", surface);
  registry.define("turn-dock", () => null);
  registry.define("input:turn-prompt", () => null);
  const sideCtx = {
    bus: sideBus,
    instanceId: "side",
    quit: () => {},
    define: (name: string, fn: (...args: unknown[]) => unknown) => { registry.define(name, fn); },
    advise: (name: string, wrapper: (next: (...args: unknown[]) => unknown, ...args: unknown[]) => unknown) =>
      registry.advise(name, wrapper),
    call: (name: string, ...args: unknown[]) => registry.call(name, ...args),
    list: () => registry.list(),
    hasBase: (name: string) => registry.hasBase(name),
    onDispose: () => {},
    getExtensionSettings: <T extends Record<string, unknown>>(_ns: string, defaults: T): T => defaults,
    getStoragePath: (ns: string) => ns,
    shell: { compositor },
  } as unknown as ExtensionContext;
  activateTuiRenderer(sideCtx);
}

/** Process-exit cleanups of every activated side-panels instance, run once. */
const exitCleanups = new Set<() => void>();
let exitHooked = false;
function hookExit(cleanup: () => void): void {
  exitCleanups.add(cleanup);
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", () => {
    for (const fn of exitCleanups) {
      try { fn(); } catch { /* best effort on the way out */ }
    }
  });
}

export function activateSidePanels(ctx: ExtensionContext, opts: SidePanelsOptions = {}): SidePanels {
  const { bus } = ctx;
  const compositor = ctx.shell?.compositor;
  const panels = new Map<string, SidePanel>();
  /** Panels not bound to a side yet: a bare /side waiting for its question,
   *  or a start whose side-started has not arrived. */
  const pending: SidePanel[] = [];
  /** Starting panels by their start's requestId — how agent:side-started and
   *  agent:side-start-failed find the panel that asked for them. */
  const byRequest = new Map<string, SidePanel>();
  let counter = 0;
  let requestCounter = 0;
  /** A fresh requestId per start — the correlation id ash echoes back. */
  const nextRequestId = (): string => `side-request-${++requestCounter}`;
  /** The side whose panel owns the screen now, if any. */
  let visible: SidePanel | null = null;

  // ── Holding main's output while a panel owns the screen ──────────
  // A visible panel draws on the alternate screen, so main's renderer output
  // is redirected to a buffer and replayed on close. The turn dock writes
  // past the compositor, so it is suspended for the hold and resumed after;
  // a turn that ends behind the panel defers its prompt redraw to the close.
  const HELD_STREAMS = ["agent", "query", "status"];
  let held: Array<{ stream: string; text: string }> = [];
  let restores: Array<() => void> = [];
  const previous = new Map<string, RenderSurface>();
  let suspendedDock: TurnDock | null = null;
  let pendingRedraw = false;

  const holdStart = (): void => {
    if (!compositor) return;
    try {
      suspendedDock = (ctx.call("turn-dock") as TurnDock | null | undefined) ?? null;
    } catch {
      suspendedDock = null;
    }
    suspendedDock?.suspend();
    for (const stream of HELD_STREAMS) {
      const target = compositor.surface(stream);
      previous.set(stream, target);
      const holdSurface: RenderSurface = {
        write: (text) => { held.push({ stream, text }); },
        writeLine: (line) => { held.push({ stream, text: line + "\n" }); },
        get columns() { return target.columns; },
        get rows() { return target.rows; },
        onResize: (cb) => target.onResize(cb),
      };
      restores.push(compositor.redirect(stream, holdSurface));
    }
  };

  const holdEnd = (): void => {
    for (const restore of restores.splice(0)) restore();
    const replay = held;
    held = [];
    for (const { stream, text } of replay) {
      const target = previous.get(stream) ?? compositor?.surface(stream);
      target?.write(text);
    }
    previous.clear();
    if (suspendedDock) {
      const dock = suspendedDock;
      suspendedDock = null;
      if (dock.isOpen) dock.resume();
    }
    if (pendingRedraw) {
      pendingRedraw = false;
      try { ctx.call("shell:on-processing-redraw"); } catch { /* no shell to redraw */ }
    }
  };

  /** A panel took the screen: hold main's output. A panel already visible
   *  hides first — its own hide advisor releases the previous hold. */
  const markVisible = (side: SidePanel): void => {
    if (visible === side) return;
    if (visible) visible.panel.hide();
    holdStart();
    visible = side;
    lastShown = side;
  };
  /** The side panel shown last: Esc on an empty steer line opens it again. */
  let lastShown: SidePanel | null = null;

  /** A panel gave the screen back (its hide/reset advisor, after the
   *  alternate-screen restore): replay what main drew meanwhile. */
  const markHidden = (side: SidePanel): void => {
    if (visible !== side) return;
    visible = null;
    holdEnd();
  };

  // A turn that ends while a panel owns the screen must not redraw the
  // prompt over the panel: defer it to the panel's close.
  ctx.advise("shell:on-processing-redraw", (next) => {
    if (visible) { pendingRedraw = true; return undefined; }
    return next();
  });

  // ── The screen mirror for the dimmed background ──────────────────
  // Created on first real panel: a TerminalBuffer fed with what the main
  // screen shows — the shell's PTY output and the compositor's streams —
  // while no side panel is visible. Its serialize() stays empty on purpose:
  // the panel's teardown would otherwise clear the screen and redraw this
  // mirror, which holds neither the prompt nor the footer; the
  // alternate-screen restore leaves the real screen as it was, and main's
  // held output is replayed on close (holdEnd).
  let mirror: TerminalBuffer | null = null;
  const screenMirror = (): TerminalBuffer => {
    if (mirror) return mirror;
    const buffer = TerminalBuffer.create();
    let pendingText = "";
    const timer = setInterval(() => {
      if (pendingText) { const data = pendingText; pendingText = ""; buffer.write(data); }
    }, 50);
    timer.unref?.();
    bus.on("shell:pty-data", ({ raw }) => { if (!visible) pendingText += raw; });
    bus.on("compositor:write", ({ text }) => { if (!visible) pendingText += text; });
    process.stdout.on("resize", () => buffer.resize(process.stdout.columns || 80, process.stdout.rows || 24));
    mirror = {
      write: (data: string) => buffer.write(data),
      flush: () => buffer.flush(),
      serialize: () => "",
      getScreenLines: (rows?: number) => buffer.getScreenLines(rows),
      resize: (cols: number, rows: number) => buffer.resize(cols, rows),
      get altScreen() { return false; },
    } as unknown as TerminalBuffer;
    return mirror;
  };

  const defaultCreatePanel = (prefix: string): PanelLike =>
    ctx.call("floating-panel:create", {
      trigger: SIDE_TRIGGER,
      dimBackground: true,
      terminalBuffer: screenMirror(),
      handlerPrefix: prefix,
    }) as PanelLike;

  // ── Panels ──────────────────────────────────────────────────────

  /** Whether the side's answer is running: ash's own mark when it answers
   *  agent:get-quests (fresh, and answered while busy), else the local flag. */
  const isRunning = (side: SidePanel): boolean => {
    if (!side.questId) return side.running;
    const { quests } = bus.emitPipe("agent:get-quests", { quests: [] });
    if (Array.isArray(quests) && quests.length > 0) {
      const quest = quests.find((q) => q.id === side.questId);
      return quest ? quest.running === true : false;
    }
    return side.running;
  };

  const dropSide = (side: SidePanel): void => {
    if (side.dropped) return;
    side.dropped = true;
    if (side.questId) panels.delete(side.questId);
    if (side.requestId) byRequest.delete(side.requestId);
    const i = pending.indexOf(side);
    if (i !== -1) pending.splice(i, 1);
    side.surface.detach();
    // reset() tears the screen down first; its advisor then releases the hold.
    side.panel.reset();
  };

  /** Enter in the panel's input: a follow-up for a bound side, the first
   *  question for a bare-/side panel. While the side answers, say so in the
   *  panel instead of sending — ash would refuse the follow-up anyway. */
  const submitToSide = (side: SidePanel, query: string): void => {
    const text = query.trim();
    if (!text || side.dropped) return;
    if (side.questId && isRunning(side)) {
      side.panel.appendLine(`${p.dim}still answering…${p.reset}`);
      return;
    }
    side.panel.appendLine(`${p.dim}❯ ${text}${p.reset}`);
    if (side.questId) {
      side.running = true;
      bus.emit("agent:side-ask", { id: side.questId, text });
      return;
    }
    // The panel's own question starts the side.
    side.starting = true;
    side.question = text;
    side.running = true;
    side.panel.setTitle(`side: ${shortPromptText(text)}`);
    const requestId = nextRequestId();
    side.requestId = requestId;
    byRequest.set(requestId, side);
    bus.emit("agent:side-start", { text, requestId });
  };

  const createSide = (questId: string | null): SidePanel => {
    const prefix = `side${++counter}`;
    const panel = (opts.createPanel ?? defaultCreatePanel)(prefix);
    const side: SidePanel = {
      panel,
      prefix,
      questId,
      question: "",
      requestId: null,
      starting: false,
      opened: false,
      running: false,
      dropped: false,
      surface: createPanelSurface(panel),
      handle: null as unknown as SidePanelHandle,
    };
    side.handle = {
      get questId() { return side.questId ?? ""; },
      isRunning: () => isRunning(side),
      show: () => { markVisible(side); side.panel.show(); },
      drop: () => dropSide(side),
    };
    panel.handlers.advise(`${prefix}:submit`, (_next, query: string) => submitToSide(side, query));
    panel.handlers.advise(`${prefix}:hide`, () => {
      markHidden(side);
      // A bare-/side panel dismissed before its question was asked has
      // nothing to keep and no tree row to reopen it from — drop it, so
      // hidden panels do not accumulate. A starting one stays: its side is
      // on the way and side-started or side-start-failed resolves it.
      if (!side.questId && !side.starting) dropSide(side);
    });
    panel.handlers.advise(`${prefix}:reset`, () => markHidden(side));
    return side;
  };

  /** A bare /side: a panel with an empty input; the question is typed there.
   *  Deferred a microtask so a submitting mode redraws its prompt first —
   *  the panel takes the screen after, not over, that redraw. */
  const openPendingPanel = (): void => {
    const side = createSide(null);
    markVisible(side);
    side.panel.open();
    side.opened = true;
    // open() clears the title and footer — they are set after it.
    side.panel.setTitle("side");
    side.panel.setFooter("enter: ask · esc: hide");
    pending.push(side);
  };

  /** Bind a panel to its side: the child host's bus gets the second renderer.
   *  `question` is the side-started event's `text`. */
  const bindSide = (side: SidePanel, id: string, sideBus: EventBus, question: string): void => {
    side.questId = id;
    side.starting = false;
    side.requestId = null;
    // No outstanding request resolves to this panel anymore.
    for (const [rid, s] of byRequest) if (s === side) byRequest.delete(rid);
    side.running = true; // ash marked the side running before emitting side-started
    side.question = question;
    panels.set(id, side);
    if (!side.opened) {
      // A `/side <question>` panel: open it now, the question in the transcript.
      // A panel the user already dismissed stays hidden — the tree reopens it.
      markVisible(side);
      side.panel.open();
      side.opened = true;
      // open() clears the title, footer and content — they are set after it.
      if (question) side.panel.setTitle(`side: ${shortPromptText(question)}`);
      side.panel.setFooter("enter: ask · esc: hide · ctrl-c: stop");
      if (question) side.panel.appendLine(`${p.dim}❯ ${question}${p.reset}`);
    }
    attachSideRenderer(sideBus, side.surface);
  };

  bus.on("agent:side-started", ({ id, bus: sideBus, text, requestId }) => {
    // The panel that asked for this side, by the start's requestId. A
    // side-started with no known requestId — started by someone else — gets
    // a fresh panel, as before.
    let side: SidePanel | undefined;
    if (requestId) {
      side = byRequest.get(requestId);
      if (side) {
        byRequest.delete(requestId);
        side.requestId = null;
        // Already bound to another side (a panel that started twice): this
        // start gets a fresh panel rather than rebinding the bound one.
        if (side.questId) side = undefined;
      }
    }
    if (!side) side = createSide(id);
    const i = pending.indexOf(side);
    if (i !== -1) pending.splice(i, 1);
    bindSide(side, id, sideBus, text);
  });

  bus.on("agent:side-start-failed", ({ requestId, error }) => {
    // The panel that asked for this start shows the error and stops waiting
    // — it can be asked again or dismissed. With no known requestId no panel
    // claims it (ash emits ui:error for a start that had none).
    if (!requestId) return;
    const side = byRequest.get(requestId);
    if (!side || side.questId) return;
    byRequest.delete(requestId);
    side.requestId = null;
    side.starting = false;
    side.running = false;
    if (!side.opened) {
      // A /side <question> panel that never opened: open it to show the error.
      markVisible(side);
      side.panel.open();
      side.opened = true;
      // open() clears the title, footer and content — they are set after it.
      side.panel.setTitle(side.question ? `side: ${shortPromptText(side.question)}` : "side");
      side.panel.setFooter("enter: ask · esc: hide");
      if (side.question) side.panel.appendLine(`${p.dim}❯ ${side.question}${p.reset}`);
    }
    side.panel.appendLine(`${p.error}error: ${error}${p.reset}`);
  });

  bus.on("agent:side-done", ({ id, error }) => {
    const side = panels.get(id);
    if (!side) return;
    side.running = false;
    side.panel.appendLine(error
      ? `${p.error}error: ${error}${p.reset}`
      : `${p.dim}— done —${p.reset}`);
  });

  // Ctrl-C while a side answers cancels the side — not main's turn, and not
  // the panel's own hide. Registered before any panel exists, so it runs
  // before the panels' own input:intercept handlers.
  bus.onPipe("input:intercept", (payload) => {
    if (payload.consumed || !isCtrlC(payload.data)) return payload;
    const side = visible;
    if (side && side.questId && isRunning(side)) {
      bus.emit("agent:side-cancel", { id: side.questId });
      return { ...payload, consumed: true };
    }
    return payload;
  });

  // ── Dropped sides ───────────────────────────────────────────────

  /** Close and release the panels of sides whose quest left the tree — a
   *  rewind, a reset, a restored conversation dropped them. An unanswered
   *  agent:get-quests says nothing, so nothing is dropped then. */
  const sweep = (): void => {
    const { quests } = bus.emitPipe("agent:get-quests", { quests: [] });
    if (!Array.isArray(quests) || quests.length === 0) return;
    for (const side of [...panels.values()]) {
      if (!quests.some((q) => q.id === side.questId)) dropSide(side);
    }
  };
  const sweepTimer = setInterval(sweep, 1000);
  sweepTimer.unref?.();
  bus.on("agent:quest-switched", sweep);
  bus.on("agent:reset-session", sweep);

  hookExit(() => {
    clearInterval(sweepTimer);
    for (const side of [...panels.values(), ...pending]) {
      try { side.panel.reset(); } catch { /* best effort on the way out */ }
    }
  });

  // ── The /side command ───────────────────────────────────────────

  /** Whether the prompt's backend answers agent:get-quests (ash) — through
   *  the input handler's mode-aware hook when there is one, else the bus. */
  const hasQuests = (): boolean => {
    if (ctx.hasBase("input:side-quests")) {
      const quests = ctx.call("input:side-quests") as QuestInfo[] | undefined;
      return Array.isArray(quests) && quests.length > 0;
    }
    const { quests } = bus.emitPipe("agent:get-quests", { quests: [] });
    return Array.isArray(quests) && quests.length > 0;
  };

  const sideCommand = (args: string): void => {
    if (!opts.createPanel && !ctx.hasBase("floating-panel:create")) {
      bus.emit("ui:error", { message: "/side needs the terminal shell — no panel is available here" });
      return;
    }
    if (!hasQuests()) {
      bus.emit("ui:error", { message: "/side needs ash — this prompt's backend has no quests" });
      return;
    }
    const text = args.trim();
    if (text) {
      // A panel record per start, bound by the requestId when side-started
      // (or side-start-failed) arrives; it opens then, not now.
      const side = createSide(null);
      side.starting = true;
      side.question = text;
      const requestId = nextRequestId();
      side.requestId = requestId;
      byRequest.set(requestId, side);
      pending.push(side);
      bus.emit("agent:side-start", { text, requestId });
      return;
    }
    queueMicrotask(openPendingPanel);
  };

  // Slash-commands loads after the shell handlers in the CLI; register now
  // when it is already up, else when the extensions finish loading.
  let commandRegistered = false;
  const registerCommand = (): void => {
    if (commandRegistered) return;
    commandRegistered = true;
    bus.emit("command:register", {
      name: "/side",
      description: "Ask on the side in a panel while main keeps working (ash)",
      handler: sideCommand,
    });
  };
  if (ctx.list().some((name) => name.startsWith("command:/"))) registerCommand();
  else bus.on("core:extensions-loaded", registerCommand);

  // The Esc tree asks for a side's panel through this handler.
  ctx.define("side:panel-for", (questId: string) => panels.get(questId)?.handle);
  // Esc on an empty steer line while main answers: the side panel shown last
  // opens again (the tree cannot open during a turn). False when there is none.
  ctx.define("side:reopen-last", (): boolean => {
    const side = lastShown;
    if (!side || side.dropped || !side.questId || visible === side) return false;
    side.handle.show();
    return true;
  });

  return {
    panelFor: (questId) => panels.get(questId)?.handle,
    sweep,
  };
}
