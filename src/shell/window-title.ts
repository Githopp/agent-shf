/**
 * The terminal's window title, kept as agent-sh's own.
 *
 * The title belongs to the shell: fish rewrites it on every prompt
 * (fish_title), zsh and bash users often have a theme that does the same,
 * and each writes an OSC 0/2 sequence into its output. Whoever writes last
 * wins, so the title agent-sh sets at startup is gone within one prompt —
 * and a terminal window or tab gives no sign that agent-sh runs in it, or
 * that its agent is working.
 *
 * So this class writes the title instead. Every title sequence the shell
 * emits is remembered and, on its way to the terminal, replaced by one that
 * carries agent-sh's mark and the activity sign of the moment:
 *
 *   idle:          ash · <the shell's title>
 *   agent working: ✳ ash · <the shell's title>
 *
 * A shell that hasn't set a title yet gets `ash` / `✳ ash` alone. Everything
 * that isn't a title sequence passes through byte-for-byte: OSC 1 sets the
 * icon name, and the other OSCs carry agent-sh's own cwd/prompt markers.
 *
 * Pure — no I/O. Shell feeds it PTY output and writes what it gets back, so
 * the whole thing is testable as strings.
 *
 * With `enabled: false` it does nothing: chunks pass through, no title written.
 */

/** BEL — the terminator prompts almost always use. */
const BEL = "\x07";
const ESC = "\x1b";
/** String terminator: the other way to end an OSC. */
const ST = "\x1b\\";
/** OSC 2 — set the window title. What setBusy() writes. */
const SET_TITLE = "\x1b]2;";

/** The mark agent-sh carries in the title, idle and while a turn runs. */
const IDLE_MARK = "ash";
const BUSY_MARK = "✳ ash";

/**
 * How long an unterminated title sequence may wait for its rest before it is
 * given up on and passed through untouched. A real title is a path or a
 * command name; anything this long isn't one, and holding it back would
 * delay unrelated output.
 */
const MAX_PENDING = 4096;

/** What an OSC at some offset turned out to be. */
type ParsedOsc =
  | { kind: "other" }
  | { kind: "pending" }
  | { kind: "title"; num: string; text: string; terminator: string; end: number };

/**
 * Read the OSC that starts at `start`. `pending` means the bytes seen so far
 * are a prefix of a title sequence and the rest hasn't arrived yet. `other`
 * means it is not a title sequence (or is malformed) and passes through.
 */
function parseOsc(data: string, start: number): ParsedOsc {
  const rest = data.slice(start);
  // A lone ESC, an ESC], or an ESC]0 / ESC]2 that lacks its `;` yet: each is
  // the start of a title sequence whose next byte may still be in the PTY.
  if (rest === ESC || rest === `${ESC}]` || rest === `${ESC}]0` || rest === `${ESC}]2`) {
    return { kind: "pending" };
  }
  if (!/^\x1b\][02];/.test(rest)) return { kind: "other" };

  const num = data[start + 2]!;
  const bodyStart = start + 4;
  for (let i = bodyStart; i < data.length; i++) {
    const ch = data[i];
    if (ch === BEL) {
      return { kind: "title", num, text: data.slice(bodyStart, i), terminator: BEL, end: i + 1 };
    }
    if (ch === ESC) {
      // An ST ends the sequence; a trailing ESC may be its first half.
      if (i + 1 >= data.length) return { kind: "pending" };
      if (data[i + 1] === "\\") {
        return { kind: "title", num, text: data.slice(bodyStart, i), terminator: ST, end: i + 2 };
      }
      return { kind: "other" };
    }
  }
  return { kind: "pending" };
}

export class WindowTitle {
  /** False when the user turned the title over to the shell. */
  private readonly enabled: boolean;
  /** The shell's own title, as last set by the shell; null before it sets one. */
  private shellTitle: string | null = null;
  private busy = false;
  /** A title sequence whose rest is still in the PTY, kept for the next chunk. */
  private tail = "";

  constructor({ enabled = true }: { enabled?: boolean } = {}) {
    this.enabled = enabled;
  }

  /**
   * Rewrite the title sequences in one PTY chunk. Each OSC 0/2 is remembered
   * and replaced by the same number and terminator carrying the decorated
   * title; every other byte is returned as it came in. An unterminated title
   * sequence at the end of the chunk is held back until the next one.
   */
  rewrite(chunk: string): string {
    if (!this.enabled) return chunk;

    const data = this.tail + chunk;
    this.tail = "";
    let out = "";
    let i = 0;

    while (i < data.length) {
      const esc = data.indexOf(ESC, i);
      if (esc < 0) {
        out += data.slice(i);
        break;
      }
      out += data.slice(i, esc);

      const parsed = parseOsc(data, esc);
      if (parsed.kind === "other") {
        out += ESC;
        i = esc + 1;
        continue;
      }
      if (parsed.kind === "pending") {
        const pending = data.slice(esc);
        if (pending.length > MAX_PENDING) out += pending;
        else this.tail = pending;
        break;
      }

      this.shellTitle = parsed.text === "" ? null : parsed.text;
      out += `${ESC}]${parsed.num};${this.current()}${parsed.terminator}`;
      i = parsed.end;
    }

    return out;
  }

  /**
   * Mark a turn as running (or not) and return the OSC 2 that puts the
   * current decorated title on the terminal. Writing it directly, rather
   * than waiting for the shell's next prompt, keeps the sign in step with
   * the agent even while the shell output is muted.
   */
  setBusy(busy: boolean): string {
    if (!this.enabled) return "";
    this.busy = busy;
    return `${SET_TITLE}${this.current()}${BEL}`;
  }

  /** The decorated title: agent-sh's mark, the activity sign, the shell's title. */
  current(): string {
    const mark = this.busy ? BUSY_MARK : IDLE_MARK;
    return this.shellTitle === null ? mark : `${mark} · ${this.shellTitle}`;
  }
}
