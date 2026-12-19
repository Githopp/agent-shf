/**
 * Terminal renderer for the input-mode prompt and autocomplete dropdown.
 * Owns screen state (cursor row/col, autocomplete line count) and the
 * ANSI redraw. The controller drives it via a small VM shape.
 */

import { visibleLen, truncateToWidth } from "../utils/ansi.js";
import { palette as p } from "../utils/palette.js";
import type { RenderSurface } from "../utils/compositor.js";
import { StdoutSurface } from "../utils/compositor.js";

export interface PromptVM {
  showBuffer: boolean;
  displayText: string;
  displayCursor: number;
  indicator: string;
  promptIcon: string;
  /** SGR colour of the icon and of the typed text: each mode key has its own
   *  (see mode-style.ts). */
  iconColor: string;
  agentInfo: { info: string };
}

/** The prompt before the typed text: agent info, indicator and the coloured sign, and its visible width. */
export function promptPrefix(vm: Pick<PromptVM, "agentInfo" | "indicator" | "promptIcon" | "iconColor">): { text: string; width: number } {
  const infoPrefix = vm.agentInfo.info
    ? `${vm.agentInfo.info} ${p.success}${vm.indicator}${p.reset} `
    : `${p.success}${vm.indicator}${p.reset} `;
  return {
    text: infoPrefix + vm.iconColor + p.bold + vm.promptIcon + " " + p.reset,
    width: visibleLen(infoPrefix) + visibleLen(vm.promptIcon) + 1,
  };
}

export interface AutocompleteVM {
  /** `match`: the part of the name a search matched, drawn in bold white.
   *  `dim`: drawn grayer than the other unselected rows (a collapsed
   *  sidequest in the Esc tree); the selected row stays readable. */
  items: { name: string; description: string; match?: [number, number]; dim?: boolean }[];
  selected: number;
  /** Left off every shown name — "/model " while picking a model's argument. */
  stripPrefix?: string;
  /** The open mode's colour for the selected row; the palette's accent when
   *  no mode is open (a command completion at the shell prompt). */
  color?: string;
  /** A dim line under the rows: what Enter and Esc do here. */
  footer?: string;
}

/** Rows a dropdown shows at once; longer lists scroll with the selection. */
const MAX_DROPDOWN_ROWS = 10;

export class TuiInputView {
  private cursorRowsBelow = 0;
  private cursorTermCol = 1;
  private autocompleteLines = 0;
  private readonly surface: RenderSurface;
  private frameBuf: string | null = null;

  constructor(surface?: RenderSurface) {
    this.surface = surface ?? new StdoutSurface();
  }

  // Frame buffering: coalesces all emit() calls until endFrame() into one
  // surface.write, bracketed by cursor hide/show so intermediate redraw
  // states never flicker through.
  beginFrame(): void {
    if (this.frameBuf === null) this.frameBuf = "\x1b[?25l";
  }

  endFrame(): void {
    if (this.frameBuf === null) return;
    const out = this.frameBuf + "\x1b[?25h";
    this.frameBuf = null;
    this.surface.write(out);
  }

  private emit(s: string): void {
    if (this.frameBuf !== null) this.frameBuf += s;
    else this.surface.write(s);
  }

  private autoFrame<T>(fn: () => T): T {
    const owned = this.frameBuf === null;
    if (owned) this.beginFrame();
    try { return fn(); } finally { if (owned) this.endFrame(); }
  }

  resetCursor(): void {
    this.cursorRowsBelow = 0;
    this.cursorTermCol = 1;
  }

  enableModeKeys(): void {
    // Kitty progressive enhancement + bracket paste (Shift+Enter → \x1b[13;2u).
    this.emit("\x1b[>1u\x1b[?2004h");
  }

  disableModeKeys(): void {
    this.emit("\x1b[<u\x1b[?2004l");
  }

  clearPromptArea(): void {
    this.autoFrame(() => {
      if (this.cursorRowsBelow > 0) {
        this.emit(`\x1b[${this.cursorRowsBelow}A`);
      }
      this.emit("\r\x1b[J");
      this.cursorRowsBelow = 0;
    });
  }

  /** Width of the terminal the prompt is drawn in. */
  get columns(): number {
    return this.surface.columns;
  }

  /** Replace the prompt with `lines` (the next drawPrompt goes below them). */
  printAbove(lines: string[]): void {
    this.autoFrame(() => {
      if (this.cursorRowsBelow > 0) {
        this.emit(`\x1b[${this.cursorRowsBelow}A`);
      }
      this.emit("\r\x1b[J");
      for (const line of lines) this.emit(`${line}\r\n`);
      this.resetCursor();
    });
  }

  drawPrompt(vm: PromptVM): void {
    this.autoFrame(() => {
      const termW = this.surface.columns;

      if (this.cursorRowsBelow > 0) {
        this.emit(`\x1b[${this.cursorRowsBelow}A`);
      }
      this.emit("\r\x1b[J");

      const head = promptPrefix(vm);
      // What you type wears the key's colour too, as the box it is sent in does.
      const text = vm.iconColor;
      const promptVisLen = head.width;

      const display = vm.showBuffer ? vm.displayText : "";
      const dCursor = vm.showBuffer ? vm.displayCursor : 0;

      if (!vm.showBuffer) {
        this.emit(head.text);
        const N = promptVisLen;
        this.cursorRowsBelow = N > 0 ? Math.ceil(N / termW) - 1 : 0;
        this.cursorTermCol = N === 0 ? 1 : (N % termW === 0 ? termW : (N % termW) + 1);
      } else if (!display.includes("\n")) {
        // DECSC/DECRC bracket the after-cursor text so the cursor lands mid-line.
        const before = display.slice(0, dCursor);
        const after = display.slice(dCursor);
        this.emit(
          head.text + text + before + p.reset +
          "\x1b7" +
          text + after + p.reset +
          "\x1b8"
        );
        const cursorVisCol = promptVisLen + visibleLen(before);
        this.cursorRowsBelow = cursorVisCol > 0 ? Math.ceil(cursorVisCol / termW) - 1 : 0;
        this.cursorTermCol = cursorVisCol === 0 ? 1 : (cursorVisCol % termW === 0 ? termW : (cursorVisCol % termW) + 1);
      } else {
        const lines = display.split("\n");
        const indent = " ".repeat(promptVisLen);

        let charsRemaining = dCursor;
        let cursorLine = 0;
        for (let li = 0; li < lines.length; li++) {
          if (charsRemaining <= lines[li]!.length) {
            cursorLine = li;
            break;
          }
          charsRemaining -= lines[li]!.length + 1;
          cursorLine = li + 1;
        }

        let output = "";
        let cursorRowFromTop = 0;
        let rowsSoFar = 0;

        for (let li = 0; li < lines.length; li++) {
          const prefix = li === 0 ? head.text : indent;
          const lineText = lines[li]!;
          const lineVisLen = promptVisLen + visibleLen(lineText);
          const lineTermRows = lineVisLen > 0 ? Math.ceil(lineVisLen / termW) : 1;

          if (li === cursorLine) {
            const before = lineText.slice(0, charsRemaining);
            const after = lineText.slice(charsRemaining);
            output += prefix + text + before + p.reset;
            output += "\x1b7";
            output += text + after + p.reset;

            const beforeVisCol = promptVisLen + visibleLen(before);
            cursorRowFromTop = rowsSoFar + (beforeVisCol > 0 ? Math.ceil(beforeVisCol / termW) - 1 : 0);
            this.cursorTermCol = beforeVisCol === 0 ? 1 : (beforeVisCol % termW === 0 ? termW : (beforeVisCol % termW) + 1);
          } else {
            output += prefix + text + lineText + p.reset;
          }

          if (li < lines.length - 1) output += "\n";
          rowsSoFar += lineTermRows;
        }

        this.emit(output + "\x1b8");
        this.cursorRowsBelow = cursorRowFromTop;
      }
    });
  }

  drawAutocomplete(vm: AutocompleteVM): void {
    if (vm.items.length === 0 && !vm.footer) return;
    this.autoFrame(() => {
      // Truncate descriptions so each row fits one physical line — a wrapped
      // row makes autocompleteLines undercount, clearAutocomplete leaves a
      // residual row, and the next drawPrompt redraws below the original
      // prompt (staircase).
      const termW = this.surface.columns;
      const lines: string[] = [];
      const total = vm.items.length;
      const rows = Math.min(total, MAX_DROPDOWN_ROWS);
      const first = Math.max(0, Math.min(vm.selected - Math.floor(rows / 2), total - rows));
      const strip = vm.stripPrefix ?? "";
      const shown = vm.items.slice(first, first + rows)
        .map((it) => ({ ...it, name: strip && it.name.startsWith(strip) ? it.name.slice(strip.length) : it.name }));
      // One name column for the rows shown, capped so a long name can't
      // push a row past the terminal width (a wrapped row breaks clearing).
      const nameCap = Math.max(12, Math.floor(termW * 0.6));
      const nameW = Math.min(nameCap, Math.max(12, ...shown.map((it) => visibleLen(it.name))));
      // The row the selection sits on wears the open mode's colour, like the
      // prompt and the box a question is sent in.
      const accent = vm.color ?? p.accent;
      for (let r = 0; r < shown.length; r++) {
        const item = { ...shown[r]! };
        if (visibleLen(item.name) > nameW) item.name = truncateToWidth(item.name, nameW);
        const overhead = 5 + nameW;
        const descBudget = Math.max(1, termW - overhead);
        const desc = visibleLen(item.description) > descBudget
          ? truncateToWidth(item.description, descBudget)
          : item.description;
        const selected = first + r === vm.selected;
        // The searched letters in bold white (underlined on the reversed row).
        const name = (restore: string): string => {
          const padded = item.name.padEnd(nameW);
          const [from, to] = item.match ?? [0, 0];
          if (to <= from || from >= item.name.length) return padded;
          const end = Math.min(to, item.name.length);
          const on = selected ? "\x1b[1;4m" : "\x1b[1;97m";
          return `${padded.slice(0, from)}${on}${padded.slice(from, end)}\x1b[22;24;39m${restore}${padded.slice(end)}`;
        };
        if (selected) {
          lines.push(
            `  \x1b[7m ${accent}${name(accent)}${p.reset}\x1b[7m ${desc} ${p.reset}`
          );
        } else if (item.dim) {
          // A collapsed sidequest: grayer than the other unselected rows.
          const faint = `${p.muted}${p.dim}`;
          lines.push(
            `   ${faint}${name(faint)} ${desc}${p.reset}`
          );
        } else {
          lines.push(
            `   ${p.muted}${name(p.muted)} ${desc}${p.reset}`
          );
        }
      }
      if (total > rows) {
        const above = first;
        const below = total - first - rows;
        const parts = [above ? `↑ ${above} more` : "", below ? `↓ ${below} more` : ""].filter(Boolean);
        lines.push(`   ${p.dim}${parts.join(" · ")}${vm.footer ? "" : " · type to filter"}${p.reset}`);
      }
      if (vm.footer) lines.push(`   ${p.dim}${truncateToWidth(vm.footer, Math.max(1, termW - 4))}${p.reset}`);

      this.emit("\n" + lines.join("\n"));
      this.autocompleteLines = lines.length;

      if (this.autocompleteLines > 0) {
        this.emit(`\x1b[${this.autocompleteLines}A`);
      }
      // Absolute column set — preceding \n may have scrolled, invalidating DECSC.
      this.emit(`\x1b[${this.cursorTermCol}G`);
    });
  }

  clearAutocomplete(): void {
    if (this.autocompleteLines <= 0) return;
    this.autoFrame(() => {
      // CSI B (cursor down, bounded) so we don't scroll on the last row.
      for (let i = 0; i < this.autocompleteLines; i++) {
        this.emit("\x1b[B\x1b[2K");
      }
      this.emit(`\x1b[${this.autocompleteLines}A\x1b[${this.cursorTermCol}G`);
      this.autocompleteLines = 0;
    });
  }
}
