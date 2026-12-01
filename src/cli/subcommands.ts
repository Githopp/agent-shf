import { runInit } from "./init.js";
import { runInstall, runUninstall, runList } from "./install.js";
import { runAuth } from "./auth/cli.js";
import { runUpdate } from "./bridge-updates.js";

type Subcommand = (args: string[]) => void | Promise<void>;

const SUBCOMMANDS: Record<string, Subcommand> = {
  init: (args) => runInit({ force: args.includes("--force") }),
  install: (args) => runInstall(args[0] ?? "", {
    force: args.includes("--force"),
    syncDeps: args.includes("--sync-deps"),
    dev: args.includes("--dev"),
  }),
  uninstall: (args) => runUninstall(args[0] ?? ""),
  update: (args) => runUpdate(args),
  list: () => runList(),
  auth: (args) => runAuth(args),
  exit: () => runExit(),
};

/**
 * `agent-sh exit`: leave the agent-sh session this shell runs in. Typing
 * `exit` (or Ctrl-D) at the prompt does the same; this is for people who
 * reach for the program name.
 */
function runExit(): void {
  const pid = Number(process.env.AGENT_SH_PID);
  if (!process.env.AGENT_SH) {
    console.error("agent-sh exit: not inside an agent-sh session.");
    process.exitCode = 1;
    return;
  }
  if (!Number.isInteger(pid) || pid <= 1) {
    // Sessions started before AGENT_SH_PID existed: say how to leave instead.
    console.error("agent-sh exit: this session predates `agent-sh exit`; type `exit` (or press Ctrl-D) to leave it.");
    process.exitCode = 1;
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    console.error(`agent-sh exit: could not signal agent-sh (pid ${pid}): ${err instanceof Error ? err.message : String(err)}`);
    console.error("Type `exit` (or press Ctrl-D) to leave the session instead.");
    process.exitCode = 1;
  }
}

export async function dispatchSubcommand(argv: string[]): Promise<boolean> {
  const handler = SUBCOMMANDS[argv[0] ?? ""];
  if (!handler) return false;
  await handler(argv.slice(1));
  return true;
}
