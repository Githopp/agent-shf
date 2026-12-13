// The PreToolUse hook for Claude Code's restricted runs under agent-sh
// (read-only and terminal-only, see index.ts), passed with --settings. Every
// tool call passes through here, whatever the permission rules say: a tool
// off the run's list is refused, and Bash is re-pointed into the host's
// bubblewrap read-only sandbox (no sandbox: no Bash).
//
//   node restrict-hook.js <base64 JSON>
//     { "mode": "read-only" | "terminal-only",
//       "allowed": ["Read", …],
//       "sandbox": { "before": [argv…], "after": [argv…] } | null }
//
// The sandbox runs `before… <command> after…`. Plain Node, no packages.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** POSIX single-quote one argument. */
export function shellQuote(arg) {
  return /^[A-Za-z0-9_\/.,:=+@%-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The hook's answer for one tool call (`input`: what Claude Code sent). */
export function decide(run, input) {
  const name = String(input?.tool_name ?? "");
  const out = (decision, extra) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, ...extra } });
  const deny = (reason) => out("deny", { permissionDecisionReason: reason });
  if (!(run?.allowed ?? []).includes(name)) return deny(`${name} is not available in ${run?.mode ?? "this"} mode.`);
  if (name !== "Bash") return out("allow");
  const toolInput = input?.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const sandbox = run.sandbox;
  if (!sandbox || typeof toolInput.command !== "string") {
    return deny("No read-only sandbox (bubblewrap) is available, so Bash is disabled.");
  }
  const argv = [...sandbox.before, toolInput.command, ...sandbox.after];
  return out("allow", { updatedInput: { ...toolInput, command: argv.map(shellQuote).join(" ") } });
}

async function main() {
  let run = null;
  try {
    run = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64").toString("utf8"));
  } catch { /* refused below: nothing is allowed */ }
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  let input = null;
  try {
    input = JSON.parse(text);
  } catch { /* refused below */ }
  process.stdout.write(JSON.stringify(decide(run, input)) + "\n");
}

/** Whether this file is the program node runs (a test imports it instead). */
function isMain() {
  try {
    return realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) await main();
