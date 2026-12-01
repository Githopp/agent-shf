const STUB_URL = new URL("./pi-sdk-stub.mjs", import.meta.url).href;

// pi-bridge imports the pi SDK under its current scope; the old
// @mariozechner name is kept so a stale import can never fall through to a
// real install (which would boot the developer's own pi with their config
// and credentials).
const PI_SDK = new Set(["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"]);

export async function resolve(specifier, context, nextResolve) {
  if (PI_SDK.has(specifier)) {
    return { url: STUB_URL, format: "module", shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
