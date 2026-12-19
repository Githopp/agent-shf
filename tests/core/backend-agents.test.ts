/** `backend:agents`: the agents a backend can run as, answered while it is
 *  inactive too (like `backend:models`). */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../../src/shell/host-types.js";

process.env.AGENT_SH_HOME = mkdtempSync(join(tmpdir(), "agent-sh-backend-agents-test-"));

const { createCore } = await import("../../src/core/index.js");

test("backend:agents: a registered backend's list, [] for an unknown one, one without a list and one that throws", () => {
  const core = createCore({} as AppConfig);
  // Nobody is activated: the lists are answered while the backends are inactive.
  core.bus.emit("agent:register-backend", {
    name: "claude-code",
    kill: () => {},
    agents: () => ["orchestrator", "reviewer"],
  });
  core.bus.emit("agent:register-backend", { name: "ash", kill: () => {} });
  core.bus.emit("agent:register-backend", {
    name: "pi",
    kill: () => {},
    agents: () => { throw new Error("not started"); },
  });

  assert.deepEqual(core.handlers.call("backend:agents", "claude-code"), ["orchestrator", "reviewer"]);
  assert.deepEqual(core.handlers.call("backend:agents", "nope"), [], "an unknown backend");
  assert.deepEqual(core.handlers.call("backend:agents", "ash"), [], "a backend that lists no agents");
  assert.deepEqual(core.handlers.call("backend:agents", "pi"), [], "a backend whose list throws");
});
