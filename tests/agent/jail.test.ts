import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import type { LlmClient } from "../../src/agent/llm-client.js";
import { EventBus } from "../../src/core/event-bus.js";
import { HandlerRegistry } from "../../src/utils/handler-registry.js";
import { bubblewrapJailArgs, insideJail, jailRoot, jailTooBroad } from "../../src/agent/jail.js";
import { getReadOnlySandbox } from "../../src/agent/read-only-sandbox.js";

const tmp = (prefix: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

test("the jail is the git work tree around the cwd, else the cwd; / and home are too broad", () => {
  const repo = tmp("jail-repo-");
  const sub = path.join(repo, "src", "deep");
  fs.mkdirSync(sub, { recursive: true });
  const plain = tmp("jail-plain-");
  try {
    if (spawnSync("git", ["init", "-q", repo]).status === 0) {
      assert.equal(jailRoot(sub), repo, "a subdirectory jails the whole project");
    }
    assert.equal(jailRoot(plain), plain);
    assert.match(jailTooBroad("/")!, /whole filesystem/);
    assert.match(jailTooBroad("/home/someone", "/home/someone")!, /whole home/);
    assert.equal(jailTooBroad(repo), null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test("insideJail follows symlinks and does not take a sibling with the same prefix", () => {
  const base = tmp("jail-inside-");
  const root = path.join(base, "proj");
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(base, "proj2"));
  fs.symlinkSync("/etc", path.join(root, "etc-link"));
  try {
    assert.ok(insideJail(root, root));
    assert.ok(insideJail(path.join(root, "a", "new", "file.txt"), root), "a path that does not exist yet");
    assert.ok(!insideJail(path.join(base, "proj2", "x"), root), "proj2 is not inside proj");
    assert.ok(!insideJail(path.join(root, "etc-link", "passwd"), root), "a link out of the project");
    assert.ok(!insideJail(path.join(root, "..", "outside"), root));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("bubblewrap jail args: read-only system, private /tmp, then the project and nix state writable", () => {
  const args = bubblewrapJailArgs("make", "/w/proj/src", "/w/proj", "/bin/bash", "/home/u");
  const at = (flag: string, value?: string) => args.findIndex((a, i) => a === flag && (value === undefined || args[i + 1] === value));
  assert.ok(at("--ro-bind", "/") >= 0);
  assert.ok(at("--tmpfs", "/tmp") < at("--bind", "/w/proj"), "the project is bound after /tmp, so one under /tmp stays");
  assert.ok(at("--bind-try", "/home/u/.cache/nix") >= 0, "nix keeps its cache");
  assert.ok(!args.includes("--unshare-net"), "the network stays on");
  assert.deepEqual(args.slice(at("--chdir")), ["--chdir", "/w/proj/src", "--", "/bin/bash", "-c", "make"]);
});

test("a real jail: the project is writable, home and /etc are not, /tmp is private", { skip: getReadOnlySandbox() ? false : "no bubblewrap" }, () => {
  const root = tmp("jail-live-");
  const marker = path.join(os.tmpdir(), `jail-live-marker-${process.pid}`);
  try {
    const script = [
      "touch ./made && echo project-ok",
      `touch "$HOME/.agent-sh-jail-test-${process.pid}" 2>/dev/null && echo home-ESCAPED || echo home-refused`,
      `echo x > ${marker} && echo tmp-ok`,
    ].join("; ");
    const r = spawnSync(getReadOnlySandbox()!.file, bubblewrapJailArgs(script, root, root, "/bin/sh"), { encoding: "utf8", timeout: 30_000 });
    assert.deepEqual(r.stdout.trim().split("\n"), ["project-ok", "home-refused", "tmp-ok"], r.stderr);
    assert.ok(fs.existsSync(path.join(root, "made")));
    assert.ok(!fs.existsSync(marker), "the jail's /tmp is its own");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(marker, { force: true });
    fs.rmSync(path.join(os.homedir(), `.agent-sh-jail-test-${process.pid}`), { force: true });
  }
});

// ── The agent loop in a jailed run ──

const call = (name: string, args: Record<string, unknown>, n: number) => ({
  index: 0, id: `call-${n}`, type: "function", function: { name, arguments: JSON.stringify(args) },
});

function harness(cwd: string, calls: Array<{ name: string; args: Record<string, unknown> }>) {
  const handlers = new HandlerRegistry();
  const bus = new EventBus();
  const requests: any[] = [];
  const rounds = [...calls.map((c, i) => ({ text: "", calls: [call(c.name, c.args, i)] })), { text: "done" }];
  handlers.define("cwd", () => cwd);
  handlers.define("dynamic-context:build", () => "");
  handlers.define("system-prompt:build", () => "test system");
  handlers.define("agent:file-read-cache", () => new Map());
  handlers.define("config:settings", () => ({ get: () => ({ toolMode: "api", autoCompact: false, thinkingLevel: "off" }) }));
  const llmClient = {
    model: "fake-model",
    async stream(request: any) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      const round = rounds[requests.length - 1] ?? { text: "done" };
      return (async function* () {
        yield { choices: [{ delta: { content: round.text ?? "", tool_calls: (round as any).calls } }] };
        yield { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      })();
    },
  } as unknown as LlmClient;
  const loop = new AgentLoop({ handlers, bus, llmClient, ambientContext: false });
  const wrote: string[] = [];
  loop.registerTool({
    name: "write", description: "write", input_schema: {}, modifiesFiles: true,
    getDisplayInfo: (args) => ({ kind: "write", locations: [{ path: args.path as string }] }),
    execute: async (args) => {
      wrote.push(args.path as string);
      return { content: "wrote", exitCode: 0, isError: false };
    },
  });
  loop.registerTool({
    name: "opaque_write", description: "writes somewhere", input_schema: {}, modifiesFiles: true,
    execute: async () => ({ content: "wrote", exitCode: 0, isError: false }),
  });
  for (const name of ["spawn_agent", "terminal_keys", "read"]) {
    loop.registerTool({ name, description: name, input_schema: {}, execute: async () => ({ content: name, exitCode: 0, isError: false }) });
  }
  return { loop, bus, requests, wrote };
}

test("a jailed run: file tools write inside the project only; escapes are hidden; the prompt says so", async () => {
  const root = tmp("jail-run-");
  try {
    const { loop, bus, requests, wrote } = harness(root, [
      { name: "write", args: { path: "notes.txt" } },
      { name: "write", args: { path: "/etc/hosts" } },
      { name: "write", args: { path: "../elsewhere.txt" } },
      { name: "spawn_agent", args: {} },
    ]);
    const shown: string[] = [];
    bus.on("agent:tool-started", (e) => shown.push(`started ${e.locations?.[0]?.path ?? e.name}`));
    bus.on("agent:tool-completed", (e) => shown.push(`completed ${e.exitCode}`));
    const result = await loop.run("fix it", { systemPrompt: "test", dynamicContext: "", jail: { root } });
    assert.deepEqual(shown.slice(2, 4), ["started /etc/hosts", "completed 1"], "a refused write is shown as a failed call");

    const tools = (requests[0]!.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    assert.ok(tools.includes("write") && tools.includes("read"));
    for (const hidden of ["opaque_write", "spawn_agent", "terminal_keys"]) assert.ok(!tools.includes(hidden), `${hidden} is hidden`);
    const system = String(requests[0]!.messages[0]!.content);
    assert.match(system, /# Jailed mode/);
    assert.ok(system.includes(`only under ${root}`));

    assert.deepEqual(wrote, ["notes.txt"]);
    const answers = result.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    assert.match(answers[1]!, /Jail: \/etc\/hosts is outside/);
    assert.match(answers[2]!, /Jail: \.\.\/elsewhere\.txt is outside/);
    assert.match(answers[3]!, /Jailed mode: spawn_agent is unavailable/);
    await loop.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("agent:submit with jail jails the project around the cwd, and refuses a jail of your whole home", async () => {
  const root = tmp("jail-submit-");
  try {
    const { loop, bus, requests } = harness(root, []);
    loop.wire();
    bus.emit("agent:submit", { query: "go", jail: true });
    await new Promise((r) => setTimeout(r, 200));
    assert.match(String(requests[0]?.messages[0]?.content), /# Jailed mode/);
    await loop.dispose();

    const home = harness(os.homedir(), []);
    home.loop.wire();
    const errors: string[] = [];
    home.bus.on("agent:error", ({ message }) => errors.push(message));
    home.bus.emit("agent:submit", { query: "go", jail: true });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(home.requests.length, 0, "nothing was sent");
    assert.match(errors[0] ?? "", /Jail: the jail would be your whole home directory/);
    await home.loop.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ash's bash tool runs jailed commands in the jail", { skip: getReadOnlySandbox() ? false : "no bubblewrap" }, async () => {
  const { createBashTool } = await import("../../src/agent/tools/bash.js");
  const root = tmp("jail-bash-");
  try {
    const bash = createBashTool({ getCwd: () => root, getEnv: () => ({ ...process.env } as Record<string, string>), bus: new EventBus() });
    const ok = await bash.execute({ command: "echo hi > here.txt && cat here.txt" }, undefined, { jail: { root } });
    assert.equal(String(ok.content).trim(), "hi");
    const outside = await bash.execute({ command: `touch "$HOME/.agent-sh-jail-bash-${process.pid}"` }, undefined, { jail: { root } });
    assert.equal(outside.isError, true);
    assert.ok(!fs.existsSync(path.join(os.homedir(), `.agent-sh-jail-bash-${process.pid}`)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.join(os.homedir(), `.agent-sh-jail-bash-${process.pid}`), { force: true });
  }
});
