/**
 * Attaching a second tui-renderer to a bus, drawing into any surface.
 * Shared by the side panels (/side) and the compare view (>>): both need
 * the same markdown, tool-line and spinner pipeline main uses, drawing
 * into a surface that is not the terminal.
 *
 * The renderer defines every handler it calls, so it gets its own
 * registry; its compositor routes the agent and status streams to the
 * surface. The query stream stays dark — the caller names each question
 * itself — and there is no footer dock or turn prompt line on the
 * attached bus.
 *
 * The attachment adds listeners to `bus` and keeps them: the caller owns
 * the bus's lifetime. A caller that attaches to a long-lived bus per turn
 * (the compare view) attaches to a throwaway wrapper bus instead and
 * relays the real bus's events into it, so dropping the wrapper drops
 * every listener.
 */
import type { ExtensionContext } from "./host-types.js";
import type { EventBus } from "../core/event-bus.js";
import type { RenderSurface } from "../utils/compositor.js";
import { DefaultCompositor, nullSurface } from "../utils/compositor.js";
import { HandlerRegistry } from "../utils/handler-registry.js";
import activateTuiRenderer from "./tui-renderer.js";

export interface RendererAttachmentOptions {
  /** The instance id the renderer's context reports. */
  instanceId?: string;
  /** The label a staged command line carries ("at your prompt:" for the
   *  agent whose command waits at the shell, "suggests:" for one whose
   *  command is only drawn). Defaults to the renderer's own. */
  stagedCommandLabel?: string;
}

export function attachRenderer(
  bus: EventBus,
  surface: RenderSurface,
  opts: RendererAttachmentOptions = {},
): void {
  const registry = new HandlerRegistry();
  const compositor = new DefaultCompositor(bus);
  compositor.setDefault("agent", surface);
  compositor.setDefault("query", nullSurface);
  compositor.setDefault("status", surface);
  registry.define("turn-dock", () => null);
  registry.define("input:turn-prompt", () => null);
  const ctx = {
    bus,
    instanceId: opts.instanceId ?? "attached",
    quit: () => {},
    define: (name: string, fn: (...args: unknown[]) => unknown) => { registry.define(name, fn); },
    advise: (name: string, wrapper: (next: (...args: unknown[]) => unknown, ...args: unknown[]) => unknown) =>
      registry.advise(name, wrapper),
    call: (name: string, ...args: unknown[]) => registry.call(name, ...args),
    list: () => registry.list(),
    hasBase: (name: string) => registry.hasBase(name),
    onDispose: () => {},
    getExtensionSettings: <T extends Record<string, unknown>>(_ns: string, defaults: T): T => defaults,
    getStoragePath: (ns: string) => ns,
    shell: { compositor },
  } as unknown as ExtensionContext;
  activateTuiRenderer(ctx);
  // Defined after activate: the renderer defines its own default, and this
  // replaces it for this attachment only.
  if (opts.stagedCommandLabel !== undefined) {
    registry.define("tui:staged-command-label", () => opts.stagedCommandLabel);
  }
}
