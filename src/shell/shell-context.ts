/** Tracks PTY commands and cwd, spills long outputs, contributes per-query
 *  `<shell_events>` (fresh user exchanges) and — under the shell frontend —
 *  the agent's folder as `<cwd>`, and the shell's as `<shell_cwd>` once they
 *  differ. Frontends without a PTY skip this. */
import type { ExtensionContext } from "./host-types.js";
import { readFileSync, realpathSync } from "node:fs";
import { getSettings } from "../core/settings.js";
import { spillOutput } from "../utils/shell-output-spill.js";
import { projectRoot } from "../utils/project-root.js";
import { conversationKey } from "./conversation.js";

// The cwd notes apply only under the shell frontend: there the agent works in the
// project folder taken when its prompt opened, while the user's shell moves on.
const SHELL_EVENTS_NOTE = `When the user runs shell commands, they appear as \`<shell_events>\` inside \`<query_context>\` on your next turn — use them to ground "fix this" / "what just happened" requests.`;

const CWD_DRIFT_NOTE = `\`<cwd>\` is the project folder your tool calls run in (relative paths resolve there): the git root ` +
  `of the folder the user was in when they opened this agent prompt, or that folder itself outside git. It does not ` +
  `follow later \`cd\`s. \`<shell_cwd>\`, when present, is the folder the user's shell is in now; a command you suggest ` +
  `for the user runs there.`;

const PREFERENCES_NOTE = `Treat the user's commands as standing preferences: check them for recurring patterns and apply them proactively, without waiting to be asked.`;

/** User commands a fresh conversation starts with when the setting is unusable. */
const DEFAULT_HISTORY_WINDOW = 10;

/** Lines a terminal-only query sees when `shellTerminalOnlyLines` is unusable. */
const DEFAULT_TERMINAL_ONLY_LINES = 1000;

interface ShellExchange {
  id: number;
  timestamp: number;
  cwd: string;
  command: string;
  /** In-context representation: full text if short, head+tail+path stub if spilled. */
  output: string;
  exitCode: number | null;
  outputLines: number;
  outputBytes: number;
  source: "user" | "agent" | "user-excluded";
  spillPath?: string;
}

export default function activate(ctx: ExtensionContext): void {
  const { bus } = ctx;
  // The agent's folder is the user's, learned from the shell, only under the
  // shell frontend (which installs ctx.shell); other frontends — e.g. ashi —
  // keep their own fixed cwd.
  const ownsAgentCwd = !!(ctx as { shell?: unknown }).shell;

  const exchanges: ShellExchange[] = [];
  let nextId = 1;
  /** The folder the user's shell is in now. */
  let shellCwd = process.cwd();
  /** The folder the agent works in, taken from the shell when the user opened
   *  a prompt; null before the first one. */
  let agentFolder: string | null = null;
  /** projectRoot per folder, asked once: the cwd advice runs on every tool call. */
  const roots = new Map<string, string>();
  const rootOf = (dir: string): string => {
    let root = roots.get(dir);
    if (root === undefined) {
      root = projectRoot(dir);
      roots.set(dir, root);
    }
    return root;
  };
  /** The agent's folder: the one its prompt opened in, or, before any, the
   *  project of where the shell is now. */
  const agentCwd = (): string => agentFolder ?? rootOf(shellCwd);
  let agentShellActive = false;
  let nextUserExcluded = false;
  /** Per backend + agent, the newest exchange id that conversation has seen.
   *  No entry: a conversation that has seen no command yet — a new one, or one
   *  just reset. Each conversation keeps its own place while another answers. */
  const seenUpTo = new Map<string, number>();
  /** Set by a folder-agent mode (history off) for its next query only. */
  let skipNext = false;
  ctx.define("shell:skip-history-once", () => { skipNext = true; });
  /** The command the next query is about (`!!command`): it goes along whatever
   *  the history switch and the window say. Kept as its id, so a query that is
   *  refused leaves nothing behind but the command you wanted seen. */
  let askedAbout: number | null = null;
  ctx.define("shell:show-last-command-once", () => { askedAbout = exchanges.at(-1)?.id ?? null; });
  /** The newest shell exchange id, for ordering another agent's turn after it. */
  ctx.define("shell:latest-command-id", () => exchanges.at(-1)?.id ?? 0);

  /** The backend answering now; null when none is named. */
  const backendNow = (): string | null =>
    (ctx.call("backend:active") as { name?: string } | null | undefined)?.name ?? null;
  const agentOf = (options: unknown): string | undefined =>
    typeof options === "object" && options !== null && typeof (options as { agent?: unknown }).agent === "string"
      ? (options as { agent: string }).agent
      : undefined;
  const conversationNow = (options: unknown): string => conversationKey(backendNow(), agentOf(options));

  // A targeted reset drops one agent's conversation. A legacy reset without an
  // agent drops every conversation of the backend answering now; other
  // backends keep what they have seen.
  bus.on("agent:reset-session", (event) => {
    const backend = backendNow();
    if (typeof event?.agent === "string") {
      seenUpTo.delete(conversationKey(backend, event.agent));
      return;
    }
    for (const key of seenUpTo.keys()) {
      const [name] = JSON.parse(key) as [string | null, string | null];
      if (name === backend) seenUpTo.delete(key);
    }
  });

  /** The id after which a conversation that has seen nothing starts: the last
   *  `shellHistoryWindow` user commands, also ones another backend already saw,
   *  but no older ones. */
  const historyStart = (): number => {
    const setting = Number(getSettings().shellHistoryWindow);
    const window = Number.isFinite(setting) ? Math.max(0, Math.floor(setting)) : DEFAULT_HISTORY_WINDOW;
    const user = exchanges.filter((ex) => ex.source === "user");
    const recent = window > 0 ? user.slice(-window) : [];
    return recent.length > 0 ? recent[0]!.id - 1 : (exchanges.at(-1)?.id ?? 0);
  };

  bus.on("shell:command-done", (e) => {
    const lines = e.output.split("\n");
    const s = getSettings();

    // Long outputs spill to a tempfile the agent can `read_file` instead of
    // carrying the full text in LLM context.
    let output = e.output;
    let spillPath: string | undefined;
    if (lines.length > s.shellTruncateThreshold) {
      const id = nextId;
      try {
        spillPath = spillOutput(id, e.output);
        output = buildSpillStub(lines, s.shellHeadLines, s.shellTailLines, spillPath);
      } catch {
        output = e.output;
        spillPath = undefined;
      }
    }

    const source: ShellExchange["source"] = agentShellActive
      ? "agent"
      : nextUserExcluded
        ? "user-excluded"
        : "user";
    if (nextUserExcluded) nextUserExcluded = false;

    exchanges.push({
      id: nextId++,
      timestamp: Date.now(),
      cwd: e.cwd,
      command: e.command,
      output,
      exitCode: e.exitCode,
      outputLines: lines.length,
      outputBytes: e.output.length,
      source,
      spillPath,
    });
  });

  // The shell moved: what an open prompt works in does not move with it.
  bus.on("shell:cwd-change", (e) => { shellCwd = e.cwd; });
  bus.on("shell:agent-exec-start", () => { agentShellActive = true; });
  bus.on("shell:agent-exec-done", () => { agentShellActive = false; });
  bus.on("shell:user-exec-exclude-next", () => { nextUserExcluded = true; });

  if (ownsAgentCwd) {
    // A prompt opened: its folder is this one's project, whatever the shell
    // does next.
    bus.on("input-mode:activate", () => { agentFolder = projectRoot(shellCwd); });
    ctx.advise("cwd", () => agentCwd());
  }

  // Advise the core handler directly: this loads before the agent host
  // attaches `ctx.agent`, so the sugar isn't available yet.
  ctx.advise("query-context:build", (next, ...args) => {
    const base = next(...args) as string;
    const conversation = conversationNow(args[0]);
    // No mark for this conversation: this query opens one that has seen none
    // of the commands, so it starts at the recent window — another
    // conversation's place is no help, it saw them from its own turn.
    const from = seenUpTo.get(conversation) ?? historyStart();
    // With history off the conversation is meant not to see the fresh ones,
    // so they count as sent. Modes use skipNext; direct submitters can pass
    // history: false with the same meaning.
    const historyOff = skipNext || (typeof args[0] === "object" && args[0] !== null
      && (args[0] as { history?: unknown }).history === false);
    const fresh = exchanges.filter((ex) => ex.source === "user"
      && (ex.id === askedAbout || (!historyOff && ex.id > from)));
    skipNext = false;
    askedAbout = null;
    let shellEvents = "";
    if (fresh.length > 0) {
      // A terminal-only run (the `?` key) has no tools, so read_file — the way
      // out of a spill stub — is out of reach: it sees the full text instead.
      const text = isTerminalOnlyQuery(args[0])
        ? formatFreshTerminalOnly(fresh)
        : fresh.map(formatExchangeTruncated).filter(Boolean).join("\n");
      if (text) shellEvents = `<shell_events>\n${text}\n</shell_events>`;
    }
    // Whatever came of it, this conversation has now seen up to here: it was
    // shown the fresh ones, and the skipped ones count as sent.
    seenUpTo.set(conversation, exchanges.at(-1)?.id ?? 0);
    const part = [ownsAgentCwd ? cwdContext(agentCwd(), shellCwd) : "", shellEvents]
      .filter(Boolean).join("\n");
    return [base, part].filter(Boolean).join("\n\n");
  });

  bus.onPipe("agent:instructions", (acc) => {
    const text = [SHELL_EVENTS_NOTE, ownsAgentCwd ? CWD_DRIFT_NOTE : "", PREFERENCES_NOTE]
      .filter(Boolean).join("\n\n");
    acc.instructions.push({ name: "shell-events", text });
    return acc;
  });

  ctx.define("shell:context-recent", (n: number = 25) => {
    const recent = exchanges.slice(-n);
    if (recent.length === 0) return "No exchanges yet.";
    return recent.map(exchangeOneLiner).join("\n");
  });

  ctx.define("shell:context-search", (query: string) => {
    if (!query.trim()) return "No query provided.";

    let regex: RegExp;
    try {
      regex = new RegExp(query, "i");
    } catch {
      const words = query.split(/\s+/).filter((w) => w.length > 0);
      regex = new RegExp(words.map(escapeRegex).join("|"), "i");
    }

    const matches: { exchange: ShellExchange; excerpts: string[] }[] = [];
    for (const ex of exchanges) {
      const text = `${ex.command}\n${ex.output}`;
      const lines = text.split("\n");
      const matchingIndices: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i]!)) matchingIndices.push(i);
      }
      if (matchingIndices.length > 0) {
        const excerpts = matchingIndices.slice(0, 5).map((idx) => {
          const start = Math.max(0, idx - 2);
          const end = Math.min(lines.length, idx + 3);
          return lines.slice(start, end).join("\n");
        });
        matches.push({ exchange: ex, excerpts });
      }
    }

    if (matches.length === 0) return `No results found for "${query}".`;
    const parts: string[] = [`Search results for "${query}" (${matches.length} exchanges):\n`];
    for (const m of matches.slice(0, 20)) {
      parts.push(`#${m.exchange.id} [shell_command]`);
      for (const excerpt of m.excerpts) parts.push(indent(excerpt, "  "));
      parts.push("");
    }
    return parts.join("\n");
  });
}

function formatExchangeTruncated(ex: ShellExchange): string {
  return formatExchange(ex, ex.output);
}

/** `dir` with its symlinks followed; as given when it cannot be read that way. */
function realPath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The agent's folder as `<cwd>`, and the user's shell folder as `<shell_cwd>`
 *  when it has moved elsewhere: a command suggested for them runs there. The
 *  shell's real path is what decides, so a shell that reached the agent's
 *  folder through a symlink is not shown a second spelling of it. */
function cwdContext(agent: string, shell: string): string {
  const lines = [`<cwd>${agent}</cwd>`];
  if (realPath(shell) !== agent) lines.push(`<shell_cwd>${shell}</shell_cwd>`);
  return lines.join("\n");
}

function formatExchange(ex: ShellExchange, output: string): string {
  const label = ex.source === "agent" ? "agent → shell" : "shell";
  let s = `#${ex.id} [${label} cwd:${ex.cwd}] $ ${ex.command}\n`;
  if (output) s += indent(output, "  ") + "\n";
  if (ex.exitCode !== null) s += `  exit ${ex.exitCode}\n`;
  return s;
}

/** A query is terminal-only when its host says so; older hosts pass a string
 *  (the query) or nothing, which is an ordinary query. */
function isTerminalOnlyQuery(options: unknown): boolean {
  return typeof options === "object" && options !== null
    && (options as { terminalOnly?: unknown }).terminalOnly === true;
}

/** Full text of an exchange: the spill file when it has one, else the text the
 *  exchanges array kept. Read on demand — the array lives for the session. */
function readFullOutput(ex: ShellExchange): string {
  if (!ex.spillPath) return ex.output;
  try {
    return readFileSync(ex.spillPath, "utf8");
  } catch {
    return ex.output;
  }
}

/** Fresh exchanges with their full output, newest command first, spending a
 *  line budget; an output over what is left keeps its head and tail, and the
 *  middle is pointed at the user's terminal instead of at read_file. */
function formatFreshTerminalOnly(fresh: ShellExchange[]): string {
  const s = getSettings();
  const setting = Number(s.shellTerminalOnlyLines);
  let remaining = Number.isFinite(setting)
    ? Math.max(0, Math.floor(setting))
    : DEFAULT_TERMINAL_ONLY_LINES;
  const shown = new Map<number, string>();
  for (let i = fresh.length - 1; i >= 0; i--) {
    const ex = fresh[i]!;
    const lines = readFullOutput(ex).split("\n");
    if (lines.length <= remaining) {
      shown.set(ex.id, lines.join("\n"));
      remaining -= lines.length;
      continue;
    }
    // Over what is left: keep a head and a tail, never more than it has.
    const keep = Math.min(lines.length, Math.max(remaining, s.shellHeadLines + s.shellTailLines));
    remaining = Math.max(0, remaining - keep);
    const head = Math.ceil(keep / 2);
    const tail = Math.floor(keep / 2);
    const omitted = lines.length - head - tail;
    shown.set(ex.id, omitted > 0
      ? [
        ...lines.slice(0, head),
        `[... ${omitted} lines not shown here — the user's terminal has them; to see them, suggest a narrower command (grep, head, tail, sed -n) ...]`,
        ...(tail > 0 ? lines.slice(-tail) : []),
      ].join("\n")
      : lines.join("\n"));
  }
  return fresh.map((ex) => formatExchange(ex, shown.get(ex.id) ?? "")).join("\n");
}

function exchangeOneLiner(ex: ShellExchange): string {
  const label = ex.source === "agent" ? "agent → shell" : "shell";
  return `#${ex.id} ${label} [cwd:${ex.cwd}]: ${ex.command} (${ex.outputLines} total lines, exit ${ex.exitCode ?? "?"})`;
}

function buildSpillStub(
  lines: string[],
  headLines: number,
  tailLines: number,
  spillPath: string,
): string {
  const omitted = lines.length - headLines - tailLines;
  return [
    ...lines.slice(0, headLines),
    `[... ${omitted} lines truncated — full output at ${spillPath}; use read_file to expand ...]`,
    ...lines.slice(-tailLines),
  ].join("\n");
}

function indent(text: string, prefix: string): string {
  return text.split("\n").map((line) => prefix + line).join("\n");
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
