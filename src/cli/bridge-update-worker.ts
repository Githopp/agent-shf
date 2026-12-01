/**
 * Detached background worker spawned by maybeStartBackgroundCheck(): checks
 * the installed bundled bridges and builds pending updates, which the next
 * agent-sh start switches to. Output goes to ~/.agent-sh/bridges/update.log.
 */
import { runBridgeUpdateCheck } from "./bridge-updates.js";

const started = new Date().toISOString();
try {
  const results = await runBridgeUpdateCheck();
  if (results === null) {
    console.log(`${started} another update check is running`);
  } else {
    for (const r of results) {
      const detail = r.status === "failed" ? `: ${r.message}`
        : r.status === "managed" ? `: ${r.reason}`
        : "";
      console.log(`${started} ${r.name} ${r.status}${detail}`);
    }
  }
} catch (err) {
  console.log(`${started} update check failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exitCode = 1;
}
