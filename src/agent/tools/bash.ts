import { executeArgv, executeCommand, findBash, killSession } from "../../utils/executor.js";
import type { EventBus } from "../../core/event-bus.js";
import type { ToolDefinition } from "../types.js";
import { bubblewrapReadOnlyArgs, getReadOnlySandbox } from "../read-only-sandbox.js";
import { getJailTools, jailCommand, jailProfile, restoredNote, restoreProtected } from "../jail.js";

export function createBashTool(opts: {
  getCwd: () => string;
  getEnv: () => Record<string, string>;
  bus: EventBus;
}): ToolDefinition {
  return {
    name: "bash",
    description:
      "Execute a bash command in an isolated subprocess. Output is captured and returned. " +
      "Does not affect the user's shell state. " +
      "cwd is set to the working directory from the shell context. " +
      "Keep commands focused; avoid long-running or blocking processes. " +
      "Always check the returned exit code before treating output as success. " +
      "Do NOT use bash for file searching — use grep/glob instead. " +
      "Do NOT use bash for reading files — use read_file instead.",
    input_schema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The bash command to execute",
        },
        timeout: {
          type: "number",
          description: "Timeout in seconds (default: 60)",
        },
        description: {
          type: "string",
          description:
            "Short description of what this command does (e.g., 'Install dependencies', 'Run test suite')",
        },
      },
      required: ["command"],
    },

    showOutput: true,
    modifiesFiles: true,

    getDisplayInfo: (args) => ({
      kind: "execute",
      icon: "▶",
      locations: [],
    }),

    async execute(args, onChunk, ctx) {
      const command = args.command as string;
      // AGENT_SH_BASH_MAX_TIMEOUT (seconds) caps what the agent may ask for (e.g. on a shared login node).
      const cap = Number(process.env.AGENT_SH_BASH_MAX_TIMEOUT) || Infinity;
      const timeout = Math.min((args.timeout as number) ?? 60, cap) * 1000;

      // Let extensions intercept before execution
      const intercepted = opts.bus.emitPipe("agent:terminal-intercept", {
        command,
        cwd: opts.getCwd(),
        intercepted: false,
        output: "",
      });
      if (intercepted.intercepted) {
        return {
          content: intercepted.output,
          exitCode: 0,
          isError: false,
        };
      }

      const cwd = opts.getCwd();
      const readOnly = ctx?.readOnly === true;
      const jail = readOnly ? undefined : ctx?.jail;
      const sandbox = readOnly ? getReadOnlySandbox() : null;
      if ((readOnly && !sandbox) || (jail && !getJailTools())) {
        return {
          content: `${readOnly ? "Read-only" : "Jailed"} mode: no OS sandbox (bubblewrap) is available, so shell commands are disabled.`,
          exitCode: 1,
          isError: true,
        };
      }

      const shell = findBash() ?? "/bin/sh";
      const profile = jail ? jailProfile(jail.root, jail.options) : null;
      const jailed = profile ? jailCommand(profile, [shell, "-c", command], { cwd }) : null;
      const { session, done } = jailed
        ? executeArgv({
            file: jailed.file,
            args: jailed.args,
            cwd,
            env: jailed.env,
            timeout,
            onOutput: onChunk,
            detached: process.platform !== "win32",
          })
        : sandbox
        ? executeArgv({
            file: sandbox.file,
            args: bubblewrapReadOnlyArgs(command, cwd, shell),
            cwd,
            env: opts.getEnv(),
            timeout,
            onOutput: onChunk,
            detached: process.platform !== "win32",
          })
        : executeCommand({
            command,
            cwd,
            env: opts.getEnv(),
            timeout,
            onOutput: onChunk,
          });
      // Keep the original command in the UI/result rather than bubblewrap's argv.
      if (sandbox || jailed) session.command = command;

      const started = Date.now();
      const onAbort = () => killSession(session);
      ctx?.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await done;
      } finally {
        ctx?.signal?.removeEventListener("abort", onAbort);
      }

      let content = session.truncated
        ? `[output truncated, showing last portion]\n${session.output}`
        : session.output;
      // A protected path that was missing and appeared in the run is put back.
      const restored = profile ? restoredNote(restoreProtected(profile)) : "";
      if (restored) content = `${content ? content + "\n" : ""}${restored}`;
      if (session.exitCode === -1 && !ctx?.signal?.aborted && Date.now() - started >= timeout - 50) {
        content = `${content ? content + "\n" : ""}[killed after the ${timeout / 1000} s timeout` +
          (timeout / 1000 === cap ? " (the most this machine allows: AGENT_SH_BASH_MAX_TIMEOUT)]" : "]");
      }

      return {
        content: content || "(no output)",
        exitCode: session.exitCode,
        isError: session.exitCode !== 0,
      };
    },
  };
}
