import { highlight } from "cli-highlight";
import { palette as p } from "./palette.js";
import { wrapLine } from "./markdown.js";

/** A code block as the lines to draw: its language, then the highlighted
 *  code, indented and wrapped to `width` columns. */
export function codeBlockLines(language: string, code: string, width: number): string[] {
  let highlighted: string;
  try {
    // highlight.js warns to console.error for unsupported languages (elisp, org, etc).
    // Suppress so it doesn't leak into the terminal.
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      const msg = args.join(" ");
      if (msg.includes("Could not find the language")) return;
      origError.apply(console, args);
    };
    try {
      highlighted = language
        ? highlight(code, { language })
        : highlight(code);  // auto-detect
    } finally {
      console.error = origError;
    }
  } catch {
    highlighted = code
      .split("\n")
      .map((l) => `${p.mdCodeBlock}${l}${p.reset}`)
      .join("\n");
  }
  const lines = highlighted.split("\n").flatMap((line) => wrapLine(`  ${line}`, width));
  return language ? [`${p.mdCodeBlockBorder}${language}${p.reset}`, ...lines] : lines;
}
