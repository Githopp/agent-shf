/** Tracks PTY commands and cwd, spills long outputs, contributes per-query
 *  `<shell_events>` (fresh user exchanges) and — under the shell frontend —
 *  `<cwd>`. Frontends without a PTY skip this. */
import type { ExtensionContext } from "./host-types.js";
import { readFileSync } from "node:fs";
import { getSettings } from "../core/settings.js";
import { spillOutput } from "../utils/shell-output-spill.js";

// The cwd-drift note applies only under the shell frontend (where the agent shares
// the user's cwd); other frontends own a fixed cwd.
const SHELL_EVENTS_NOTE = `When the user runs shell commands, they appear as \`<shell_events>\` inside \`<query_context>\` on your next turn — use them to ground "fix this" / "what just happened" requests.`;

const CWD_DRIFT_NOTE = `\`<cwd>\` is the working directory your own tool calls run in: relative paths resolve against it, and it follows the user's shell \`cd\`, so it can change from one turn to the next. Always act on the latest \`<cwd>\`, not one from earlier in the conversation.`;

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
  // The agent shares the user's cwd only under the shell frontend (which installs
  // ctx.shell); other frontends — e.g. ashi — keep their own fixed cwd.
  const ownsAgentCwd = !!(ctx as { shell?: unknown }).shell;

  const exchanges: ShellExchange[] = [];
  let nextId = 1;
  let currentCwd = process.cwd();
  let agentShellActive = false;
  let nextUserExcluded = false;
  /** Newest exchange id the agent's conversation has seen. */
  let lastSeq = 0;
  /** The backend that received the last query context; another one (or a
   *  reset) starts a conversation that has seen none of the earlier ones. */
  let lastBackend: string | null | undefined;
  let sessionFresh = true;
  bus.on("agent:reset-session", () => { sessionFresh = true; });
  /** Set by a folder-agent mode (history off) for its next query only. */
  let skipNext = false;
  ctx.define("shell:skip-history-once", () => { skipNext = true; });

  /** A fresh conversation gets the last `shellHistoryWindow` user commands,
   *  also ones an earlier conversation already saw, but no older ones. */
  const rewindForFreshSession = (): void => {
    const setting = Number(getSettings().shellHistoryWindow);
    const window = Number.isFinite(setting) ? Math.max(0, Math.floor(setting)) : DEFAULT_HISTORY_WINDOW;
    const user = exchanges.filter((ex) => ex.source === "user");
    const recent = window > 0 ? user.slice(-window) : [];
    const before = recent.length > 0 ? recent[0]!.id - 1 : (exchanges.at(-1)?.id ?? 0);
    lastSeq = before;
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

  bus.on("shell:cwd-change", (e) => { currentCwd = e.cwd; });
  bus.on("shell:agent-exec-start", () => { agentShellActive = true; });
  bus.on("shell:agent-exec-done", () => { agentShellActive = false; });
  bus.on("shell:user-exec-exclude-next", () => { nextUserExcluded = true; });

  if (ownsAgentCwd) ctx.advise("cwd", () => currentCwd);

  // Advise the core handler directly: this loads before the agent host
  // attaches `ctx.agent`, so the sugar isn't available yet.
  ctx.advise("query-context:build", (next, ...args) => {
    const base = next(...args) as string;
    const backend = (ctx.call("backend:active") as { name?: string } | null | undefined)?.name ?? null;
    if (lastBackend !== undefined && backend !== lastBackend) sessionFresh = true;
    lastBackend = backend;
    if (sessionFresh) {
      sessionFresh = false;
      rewindForFreshSession();
    }
    const fresh = exchanges.filter((ex) => ex.id > lastSeq && ex.source === "user");
    let shellEvents = "";
    if (skipNext) {
      // The conversation is meant not to see these, so they count as sent.
      skipNext = false;
      lastSeq = exchanges.at(-1)?.id ?? lastSeq;
    } else if (fresh.length > 0) {
      lastSeq = exchanges[exchanges.length - 1]!.id;
      // A terminal-only run (the `?` key) has no tools, so read_file — the way
      // out of a spill stub — is out of reach: it sees the full text instead.
      const text = isTerminalOnlyQuery(args[0])
        ? formatFreshTerminalOnly(fresh)
        : fresh.map(formatExchangeTruncated).filter(Boolean).join("\n");
      if (text) shellEvents = `<shell_events>\n${text}\n</shell_events>`;
    }
    const part = ownsAgentCwd
      ? [`<cwd>${currentCwd}</cwd>`, shellEvents].filter(Boolean).join("\n")
      : shellEvents;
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
