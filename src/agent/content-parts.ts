/**
 * Mistral's OpenAI-compatible endpoint sends `delta.content` / `message.content`
 * as an array of typed parts — text, and thinking whose payload is itself text
 * parts — where the OpenAI shape is a bare string. Reading such a value as a
 * string yields "[object Object]". Split the parts instead, and ignore anything
 * that is not recognisably text: an unknown part is dropped, never String()-ed.
 */
export function splitContent(content: unknown): { text: string; thinking: string } {
  if (typeof content === "string") return { text: content, thinking: "" };
  if (!Array.isArray(content)) return { text: "", thinking: "" };
  let text = "";
  let thinking = "";
  for (const part of content) {
    if (typeof part === "string") { text += part; continue; }
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown; thinking?: unknown };
    if (p.type === "text") {
      if (typeof p.text === "string") text += p.text;
    } else if (p.type === "thinking") {
      if (typeof p.thinking === "string") {
        thinking += p.thinking;
      } else if (Array.isArray(p.thinking)) {
        for (const inner of p.thinking) {
          if (inner && typeof inner === "object" && typeof (inner as { text?: unknown }).text === "string") {
            thinking += (inner as { text: string }).text;
          }
        }
      }
    }
  }
  return { text, thinking };
}
