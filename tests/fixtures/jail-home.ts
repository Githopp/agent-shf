/**
 * Imported first by tests that build jails: agent-sh's home (where a jail
 * keeps its nix cache, harness copies and quarantine) is a temp folder for
 * this test process, not yours. It goes when the process ends.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

if (!process.env.AGENT_SH_JAIL_TEST_HOME) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-jail-test-"));
  process.env.AGENT_SH_HOME = home;
  process.env.AGENT_SH_JAIL_TEST_HOME = home;
  process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
}
