/**
 * Output modes: how much of a turn is drawn (`outputMode` in settings).
 *
 * `/output quiet|normal|full` picks one and saves it, like `/theme`;
 * `/output` alone says the current mode. Ctrl-O cycles normal → full → quiet.
 * The renderer draws from `output:mode` (and the setting at startup); this
 * extension only owns the choice.
 */
import type { ExtensionContext } from "../shell/host-types.js";
import { getSettings, updateSettings } from "../core/settings.js";

/** `quiet`: the query box, the answer and errors; `normal`: everything;
 *  `full`: like normal, with thinking text. */
export type OutputMode = "quiet" | "normal" | "full";

declare module "../core/event-bus.js" {
  interface BusEvents {
    /** The output mode changed: a turn draws from now on accordingly. */
    "output:mode": { mode: OutputMode };
  }
}

const MODES: OutputMode[] = ["quiet", "normal", "full"];

/** The order Ctrl-O walks: normal → full → quiet → normal. */
const CYCLE: OutputMode[] = ["normal", "full", "quiet"];

function isMode(value: string): value is OutputMode {
  return (MODES as string[]).includes(value);
}

export default function activate(ctx: ExtensionContext): void {
  const { bus } = ctx;
  const configured = getSettings().outputMode;
  let mode: OutputMode = configured && isMode(configured) ? configured : "normal";

  /** Put the mode in force and save it; false when the file could not be
   *  written (the mode still holds for this session). */
  function apply(next: OutputMode): boolean {
    mode = next;
    bus.emit("output:mode", { mode: next });
    return updateSettings({ outputMode: next });
  }

  function announce(saved: boolean): void {
    bus.emit("ui:info", { message: `Output: ${mode} (${saved ? "saved as default" : "this session only; settings not saved"})` });
  }

  ctx.registerCommand("/output", `How much of a turn is drawn (${MODES.join(", ")})`, (args) => {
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
  });

  // Modes complete (/output q → /output quiet; all three after a space), the
  // active one marked.
  bus.onPipe("autocomplete:request", (payload) => {
    if (payload.command !== "/output") return payload;
    const partial = (payload.commandArgs ?? "").trim().toLowerCase();
    const items = MODES
      .filter((name) => name.startsWith(partial))
      .map((name) => ({ name: `/output ${name}`, description: name === mode ? "(active)" : "", active: name === mode }));
    return items.length > 0 ? { ...payload, items: [...payload.items, ...items] } : payload;
  });

  // Ctrl-O cycles the modes while an agent runs and at the shell prompt.
  bus.on("input:keypress", (e) => {
    if (e.key !== "\x0f") return;
    announce(apply(CYCLE[(CYCLE.indexOf(mode) + 1) % CYCLE.length]!));
  });
}
