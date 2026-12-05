// Loaded by pi when agent-sh runs it in its jail, as a process of its own
// (`pi --mode rpc`, see index.ts). In-process pi gets the same from the
// bridge's own extension; here, across the jail's walls:
//  - suggest_command: agent-sh sees the tool call in pi's events and stages
//    the command at your shell prompt.
//  - the agent mode's system prompt and the jail's notes for each run, from
//    the file agent-sh writes before each prompt (AGENT_SH_PI_RUN).
import { readFileSync } from "node:fs";

export default function agentSh(pi) {
  pi.on("before_agent_start", (event) => {
    let run;
    try {
      run = JSON.parse(readFileSync(process.env.AGENT_SH_PI_RUN ?? "", "utf8"));
    } catch {
      return undefined;
    }
    if (run?.mode?.mode === "replace") {
      return { systemPrompt: [run.mode.text, run.jail].filter(Boolean).join("\n\n") };
    }
    const sections = { ...(event.systemPromptOptions.sections ?? {}) };
    if (run?.mode?.text) sections.agent_sh_mode = run.mode.text;
    if (run?.jail) sections.agent_sh_jail = run.jail;
    event.systemPromptOptions.sections = sections;
    return undefined;
  });

  pi.registerTool({
    name: "suggest_command",
    label: "suggest command",
    description:
      "Stage a shell command at the user's prompt. After this response completes, the " +
      "command appears in their shell prompt, ready to edit or run with Enter. Use it " +
      "whenever the user asks for a command, instead of telling them to copy-paste one. " +
      "Only the most recent call matters. Call with an empty string to clear.",
    promptSnippet: "suggest_command: stage one shell command at the user's prompt for them to run",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command; multi-line commands are joined into one line." },
      },
      required: ["command"],
    },
    async execute(_toolCallId, params) {
      const command = String(params?.command ?? "").trim().replace(/\n/g, " ");
      const text = command ? `Will place at the shell prompt: ${command}` : "Cleared pending command suggestion.";
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}
