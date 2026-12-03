/**
 * The TUI renderer as the shell frontend loads it (registerShellHandlers),
 * with its surfaces replaced by a recording one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_HOME = mkdtempSync(join(tmpdir(), "agent-sh-tui-renderer-test-"));
process.env.AGENT_SH_HOME = TEST_HOME;

const { createCore } = await import("../../src/core/index.js");
const { registerShellHandlers } = await import("../../src/shell/index.js");
type EventBus = import("../../src/core/event-bus.js").EventBus;

function harness(): { bus: EventBus; written: string[]; kill(): void } {
  const core = createCore({});
  const ctx = core.extensionContext({ quit() {} });
  registerShellHandlers(ctx);
  const written: string[] = [];
  const surface = {
    write: (s: string) => { written.push(s); },
    writeLine: (line: string) => { written.push(`${line}\n`); },
    columns: 80,
    rows: 24,
    onResize: () => () => {},
  };
  for (const stream of ["agent", "query", "status"]) ctx.shell!.compositor.setDefault(stream, surface);
  return { bus: ctx.bus, written, kill: () => core.kill() };
}

/** The title of the query box in `drawn`: the text between ╭ and the first dash run. */
function boxTitle(drawn: string): string {
  const m = /╭\x1b\[0m (.*?) \x1b\[36m─/.exec(drawn);
  assert.ok(m, `a query box was drawn:\n${JSON.stringify(drawn.slice(0, 200))}`);
  return m[1]!;
}

test("the query box repeats the sign of the mode the query came from, in its colour", () => {
  const h = harness();
  // A # mode handed in the query (input-mode:query comes before the backend
  // picks it up and announces it as agent:query).
  h.bus.emit("input-mode:query", { id: "agent-23", promptIcon: "#", color: "\x1b[35m" });
  h.bus.emit("agent:query", { query: "what just happened" });
  assert.equal(boxTitle(h.written.join("")), "\x1b[35m\x1b[1m#\x1b[0m");
  // A message steered into the running turn belongs to the same mode.
  h.written.length = 0;
  h.bus.emit("agent:query", { query: "and before that?" });
  assert.equal(boxTitle(h.written.join("")), "\x1b[35m\x1b[1m#\x1b[0m");
  h.bus.emit("agent:processing-done", {});

  // With no mode behind a query (a remote session, a script): the usual ❯.
  h.written.length = 0;
  h.bus.emit("agent:query", { query: "from elsewhere" });
  assert.equal(boxTitle(h.written.join("")), "\x1b[36m\x1b[1m❯\x1b[0m");
  h.bus.emit("agent:processing-done", {});
  h.kill();
});

test("a mode whose query is refused leaves no sign behind for the next query", () => {
  const h = harness();
  h.bus.emit("input-mode:query", { id: "agent-3f", promptIcon: "?", color: "\x1b[96m" });
  // The mode refuses (no agent:query): start, error, done.
  h.bus.emit("agent:processing-start", {});
  h.bus.emit("agent:error", { message: "refused" });
  h.bus.emit("agent:processing-done", {});

  h.written.length = 0;
  h.bus.emit("agent:query", { query: "from elsewhere" });
  assert.equal(boxTitle(h.written.join("")), "\x1b[36m\x1b[1m❯\x1b[0m");
  h.bus.emit("agent:processing-done", {});
  h.kill();
});
