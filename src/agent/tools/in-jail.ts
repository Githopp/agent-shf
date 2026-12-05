import type { ToolExecutionContext, ToolResult } from "../types.js";
import type { FileReadCache } from "./read-file.js";

/**
 * A jailed call of one of ash's file tools: it runs in the session's jail
 * worker, which calls the same tool there (without a jail). Loaded on first
 * use, so the worker itself does not load agent-sh's side of it.
 */
export async function inJail(
  ctx: ToolExecutionContext & { jail: NonNullable<ToolExecutionContext["jail"]> },
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  onChunk?: (chunk: string) => void,
  opts: { modifies?: boolean; cache?: FileReadCache; cacheKey?: string } = {},
): Promise<ToolResult> {
  const { runToolInJail } = await import("../jail-worker.js");
  return runToolInJail(ctx.jail, name, args, cwd, { onChunk, signal: ctx.signal, ...opts });
}
