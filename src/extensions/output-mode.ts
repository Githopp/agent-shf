/**
 * Output modes: how much of a turn is drawn (`outputMode` in settings).
 *
 * `/output clean|think|normal|full|focus` picks one and saves it, like
 * `/theme`; `/output` alone says the current mode. The `output` and `focus`
 * sections of `/settings` set the same two settings from menus. Ctrl-O cycles
 * normal → think → clean → focus → full → normal. `/focus` toggles focus and
 * picks how its frame moves
 * (`focusAnimation` in settings). The renderer draws from `output:mode` and
 * `output:focus-animation` (and the settings at startup); this extension only
 * owns the choice.
 */
import type { ExtensionContext } from "../shell/host-types.js";
import { getSettings, updateSettings } from "../core/settings.js";

/** `clean`: the query box, the answer and errors; `think`: like clean, with
 *  the thinking text streamed; `normal`: everything; `full`: like normal,
 *  with thinking text; `focus`: while the agent works only the question's
 *  box, its frame animated, and the prompt, then the answer in one piece. */
export type OutputMode = "clean" | "think" | "normal" | "full" | "focus";

/** How the frame of the question's box moves in focus while the agent works:
 *  `light` a light runs around the frame, `pulse` the whole frame slowly
 *  brightens and dims, `off` a still frame. */
export type FocusAnimation = "light" | "pulse" | "off";

declare module "../core/event-bus.js" {
  interface BusEvents {
    /** The output mode changed: a turn draws from now on accordingly. */
    "output:mode": { mode: OutputMode };
    /** The focus frame's animation changed: the question's box draws it so. */
    "output:focus-animation": { animation: FocusAnimation };
  }
}

const MODES: OutputMode[] = ["clean", "think", "normal", "full", "focus"];

/** The order Ctrl-O walks, from the most drawn to the least and round again:
 *  full → normal → think → clean → focus → full. It goes on from the saved
 *  mode. */
const CYCLE: OutputMode[] = ["full", "normal", "think", "clean", "focus"];

const ANIMATIONS: FocusAnimation[] = ["light", "pulse", "off"];

/** Each mode in a few words, for the /settings output menu. */
const MODE_TEXT: Record<OutputMode, string> = {
  clean: "your question and the answer only",
  think: "your question, the agent's thinking and the answer",
  normal: "the agent's work too, long output cut",
  full: "nothing cut: thinking, each call's arguments, whole output",
  focus: "only your question while the agent works, then the answer",
};

/** Each animation in a few words, for the /settings focus menu. */
const ANIMATION_TEXT: Record<FocusAnimation, string> = {
  light: "a light runs around the frame",
  pulse: "the frame slowly brightens and dims",
  off: "a still frame",
};

function isMode(value: string): value is OutputMode {
  return (MODES as string[]).includes(value);
}

function isAnimation(value: string): value is FocusAnimation {
  return (ANIMATIONS as string[]).includes(value);
}

export default function activate(ctx: ExtensionContext): void {
  const { bus } = ctx;
  const settings = getSettings();
  let mode: OutputMode = settings.outputMode && isMode(settings.outputMode) ? settings.outputMode : "normal";
  let animation: FocusAnimation = settings.focusAnimation ?? "light";
  /** The mode focus was turned on from: `/focus` alone goes back to it. */
  let beforeFocus: OutputMode | undefined;

  /** Put the mode in force and save it; false when the file could not be
   *  written (the mode still holds for this session). */
  function apply(next: OutputMode): boolean {
    if (next === "focus" && mode !== "focus") beforeFocus = mode;
    mode = next;
    bus.emit("output:mode", { mode: next });
    return updateSettings({ outputMode: next });
  }

  function announce(saved: boolean): void {
    bus.emit("ui:info", { message: `Output: ${mode} (${saved ? "saved as default" : "this session only; settings not saved"})` });
  }

  function announceAnimation(saved: boolean): void {
    bus.emit("ui:info", { message: `Focus: ${animation} (${saved ? "saved as default" : "this session only; settings not saved"})` });
  }

  /** /output and /settings output: alone, say the mode; else set it. */
  function outputCommand(args: string): void {
    const name = args.trim().toLowerCase();
    if (!name) {
      bus.emit("ui:info", { message: `Output: ${mode}. Modes: ${MODES.join(", ")}` });
      return;
    }
    if (!isMode(name)) {
      bus.emit("ui:error", { message: `Unknown output mode: ${name}. Modes: ${MODES.join(", ")}` });
      return;
    }
    announce(apply(name));
  }

  /** Set and save the focus frame's animation; false: not saved. */
  function setAnimation(next: FocusAnimation): boolean {
    animation = next;
    const saved = updateSettings({ focusAnimation: next });
    bus.emit("output:focus-animation", { animation: next });
    return saved;
  }

  ctx.registerCommand("/output", `How much of a turn is drawn (${MODES.join(", ")})`, outputCommand);

  // `/focus` alone toggles; `/focus light|pulse|off` picks the frame's
  // animation and turns focus on. One info line either way.
  ctx.registerCommand("/focus", "Hide the agent's work while it runs: only your question, its frame animated (light, pulse, off)", (args) => {
    const wanted = args.trim().toLowerCase();
    if (!wanted) {
      announce(apply(mode === "focus" ? beforeFocus ?? "normal" : "focus"));
      return;
    }
    if (!isAnimation(wanted)) {
      bus.emit("ui:error", { message: `Unknown focus animation: ${wanted}. Animations: ${ANIMATIONS.join(", ")}` });
      return;
    }
    const saved = setAnimation(wanted);
    if (mode !== "focus") apply("focus");
    announceAnimation(saved);
  });

  bus.emit("settings:register-section", {
    name: "output",
    order: 40,
    description: () => `${mode} — how much of a turn is drawn (Ctrl-O cycles it)`,
    menu: (words) => (words.length > 0 ? [] : MODES.map((name) => ({
      value: name, description: MODE_TEXT[name], active: name === mode,
    }))),
    handler: outputCommand,
  });

  // Only the setting: unlike /focus <animation>, it leaves the output mode
  // as it is, so it can be set before focus is turned on.
  bus.emit("settings:register-section", {
    name: "focus",
    order: 50,
    description: () => `${animation} — how the frame moves in focus output`,
    menu: (words) => (words.length > 0 ? [] : ANIMATIONS.map((name) => ({
      value: name, description: ANIMATION_TEXT[name], active: name === animation,
    }))),
    handler: (args) => {
      const wanted = args.trim().toLowerCase();
      if (!wanted) {
        bus.emit("ui:info", { message: `Focus: ${animation}. Animations: ${ANIMATIONS.join(", ")}` });
        return;
      }
      if (!isAnimation(wanted)) {
        bus.emit("ui:error", { message: `Unknown focus animation: ${wanted}. Animations: ${ANIMATIONS.join(", ")}` });
        return;
      }
      announceAnimation(setAnimation(wanted));
    },
  });

  // Modes complete (/output c → /output clean; all five after a space) and so
  // do the focus animations once a prefix is typed (/focus p → /focus pulse),
  // the active one marked.
  bus.onPipe("autocomplete:request", (payload) => {
    const partial = (payload.commandArgs ?? "").trim().toLowerCase();
    if (payload.command === "/output") {
      const items = MODES
        .filter((name) => name.startsWith(partial))
        .map((name) => ({ name: `/output ${name}`, description: name === mode ? "(active)" : "", active: name === mode }));
      return items.length > 0 ? { ...payload, items: [...payload.items, ...items] } : payload;
    }
    if (payload.command === "/focus") {
      // `/focus` alone toggles focus, so it must not open a menu.
      if (!partial) return payload;
      const items = ANIMATIONS
        .filter((name) => name.startsWith(partial))
        .map((name) => ({ name: `/focus ${name}`, description: name === animation ? "(active)" : "", active: name === animation }));
      return items.length > 0 ? { ...payload, items: [...payload.items, ...items] } : payload;
    }
    return payload;
  });

  // Ctrl-O cycles the modes while an agent runs and at the shell prompt.
  bus.on("input:keypress", (e) => {
    if (e.key !== "\x0f") return;
    announce(apply(CYCLE[(CYCLE.indexOf(mode) + 1) % CYCLE.length]!));
  });
}
