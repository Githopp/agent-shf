import "../fixtures/jail-home.js";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { getJailTools, jailDir } from "../../src/agent/jail.js";
import {
  deniedNote, egressAllowed, egressHosts, harnessEnv, harnessMounts, jailInstructionsFor, jailSpawn, startEgressProxy,
} from "../../src/agent/jail-harness.js";

const tmp = (prefix: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const noJail = getJailTools() ? false : "no usable bubblewrap";

test("claude-code keeps ~/.claude: settings, plugins and the scripts its hooks run read-only, its own copies of the rest", () => {
  const home = tmp("harness-home-");
  try {
    const dir = path.join(home, ".claude");
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "bin", "status.sh"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
      statusLine: { type: "command", command: `bash ${path.join(dir, "bin", "status.sh")}` },
      hooks: { Stop: [{ hooks: [{ type: "command", command: "~/.claude/hooks/notify.sh --loud" }] }] },
    }));
    fs.writeFileSync(path.join(home, ".claude.json"), '{"mcpServers":{}}');

    const m = harnessMounts("claude-code", home)!;
    assert.deepEqual(m.rw, [dir]);
    for (const p of ["settings.json", "plugins", "skills", "agents", "commands", "output-styles", "bin/status.sh"]) {
      assert.ok(m.protect.includes(path.join(dir, p)), `${p} is read-only`);
    }
    for (const p of ["settings.local.json", "CLAUDE.md", "hooks/notify.sh"]) {
      assert.ok(m.absent.includes(path.join(dir, p)), `${p}, missing, is moved away if a run makes it`);
    }
    assert.ok(fs.statSync(path.join(dir, "plugins")).isDirectory(), "a missing folder of its own is made empty, to hold it read-only");
    const dests = m.private.map((p) => p.dest);
    for (const p of ["shell-snapshots", "daemon", "jobs", "sessions"]) assert.ok(dests.includes(path.join(dir, p)), `${p} is the jail's own`);
    const config = m.private.find((p) => p.dest === path.join(home, ".claude.json"))!;
    assert.ok(config.src.startsWith(jailDir()), "~/.claude.json is a copy");
    assert.equal(fs.readFileSync(config.src, "utf8"), '{"mcpServers":{}}', "taken fresh at the start");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Vibe, pi and opencode: their trust lists, settings and extensions read-only", () => {
  const home = tmp("harness-home-");
  const before = { ...process.env };
  try {
    for (const k of ["VIBE_HOME", "PI_CODING_AGENT_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) delete process.env[k];
    fs.mkdirSync(path.join(home, ".vibe"));
    fs.writeFileSync(path.join(home, ".vibe", "trusted_folders.toml"), "");
    const vibe = harnessMounts("vibe", home)!;
    assert.deepEqual(vibe.rw, [path.join(home, ".vibe")]);
    assert.ok(vibe.protect.includes(path.join(home, ".vibe", "trusted_folders.toml")));
    assert.ok(vibe.absent.includes(path.join(home, ".vibe", "config.toml")));

    fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(path.join(home, ".pi", "agent", "trust.json"), "{}");
    const pi = harnessMounts("pi", home)!;
    assert.deepEqual(pi.rw, [path.join(home, ".pi", "agent")]);
    assert.ok(pi.protect.includes(path.join(home, ".pi", "agent", "trust.json")));
    assert.ok(pi.protect.includes(path.join(home, ".pi", "agent", "extensions")));

    fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
    const oc = harnessMounts("opencode", home)!;
    assert.deepEqual(oc.rw, [path.join(home, ".local/share/opencode"), path.join(home, ".local/state/opencode")]);
    assert.ok(oc.protect.includes(path.join(home, ".config/opencode")), "its config");
    assert.ok(oc.protect.includes(path.join(home, ".local/share/opencode/bin")), "the programs it keeps");
    assert.deepEqual(oc.private.map((p) => p.dest), [path.join(home, ".cache/opencode")], "the packages it installs are the jail's");

    assert.equal(harnessMounts("gemini", home), undefined, "an agent it does not know keeps nothing");
  } finally {
    Object.assign(process.env, before);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a harness gets its own variables and provider keys, not git's or SSH's or your session's", () => {
  const env = harnessEnv("claude-code", {
    ANTHROPIC_API_KEY: "a", CLAUDE_CODE_ENTRYPOINT: "sdk-ts", OPENROUTER_API_KEY: "o", LANG: "C.UTF-8",
    SSH_AUTH_SOCK: "/run/ssh", GIT_ASKPASS: "x", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    AWS_SECRET_ACCESS_KEY: "s", GITHUB_TOKEN: "t", MISTRAL_API_KEY: "m",
  });
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_API_KEY", "CLAUDE_CODE_ENTRYPOINT", "LANG", "MISTRAL_API_KEY", "OPENROUTER_API_KEY"]);
  assert.ok("AWS_SECRET_ACCESS_KEY" in harnessEnv("claude-code", { CLAUDE_CODE_USE_BEDROCK: "1", AWS_SECRET_ACCESS_KEY: "s" }),
    "AWS credentials only for Bedrock");
  assert.deepEqual(Object.keys(harnessEnv("vibe", { VIBE_HOME: "/v", CLAUDE_CODE_X: "1" })), ["VIBE_HOME"]);
});

test("web off: the hosts a harness reaches, and how they match", () => {
  const hosts = egressHosts("claude-code", { ANTHROPIC_BASE_URL: "https://gw.example.com:8443/v1" }, ["*.corp.example"]);
  assert.ok(hosts.includes("api.anthropic.com"));
  assert.ok(hosts.includes("gw.example.com:8443"), "a *_BASE_URL it is pointed at");
  assert.ok(hosts.includes("*.corp.example"), "what the egress setting adds");
  assert.ok(egressAllowed(hosts, "api.anthropic.com", 443));
  assert.ok(!egressAllowed(hosts, "api.anthropic.com", 80), "port 443 unless said");
  assert.ok(egressAllowed(hosts, "gw.example.com", 8443));
  assert.ok(egressAllowed(hosts, "llm.corp.example", 443));
  assert.ok(!egressAllowed(hosts, "corp.example.evil.com", 443));
  assert.ok(!egressAllowed(hosts, "example.com", 443));
  assert.deepEqual(egressHosts("some-acp-agent", {}), [], "an agent it does not know: none but what you add");
  assert.equal(deniedNote(["http-intake.logs.us5.datadoghq.com"]), "", "telemetry is refused without a word");
  assert.equal(deniedNote(["pi.dev"]), "", "and so is pi's update check");
  assert.match(deniedNote(["example.com", "x.sentry.io"]), /example\.com was refused/);
});

test("web off: pi reaches the https providers its own models.json sets up", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-home-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  try {
    fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(path.join(home, ".pi", "agent", "models.json"), JSON.stringify({
      providers: {
        gw: { baseUrl: "https://llm.example.org:9443/v1" },
        local: { baseUrl: "http://127.0.0.1:8080/v1" },
        broken: { baseUrl: "not a url" },
      },
    }));
    const hosts = egressHosts("pi", {}, [], home);
    assert.ok(hosts.includes("llm.example.org:9443"));
    assert.ok(hosts.includes("api.mistral.ai"), "and the providers pi knows");
    assert.ok(!hosts.some((h) => h.startsWith("127.0.0.1")), "plain http on loopback is not the proxy's to pass");
    assert.ok(!egressHosts("vibe", {}, [], home).includes("llm.example.org:9443"), "pi's settings are pi's");
  } finally {
    if (saved !== undefined) process.env.PI_CODING_AGENT_DIR = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the egress proxy tunnels to allowed hosts only, and lists the rest", async () => {
  const dir = tmp("egress-");
  const target = net.createServer((c) => c.end("hello from the target"));
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  const port = (target.address() as net.AddressInfo).port;
  const socket = path.join(dir, "egress.sock");
  const proxy = startEgressProxy(socket, [`127.0.0.1:${port}`]);
  const ask = (to: string) => new Promise<string>((resolve) => {
    const c = net.connect(socket);
    let got = "";
    c.on("connect", () => c.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\n\r\n`));
    c.on("data", (d) => { got += d.toString(); });
    c.on("close", () => resolve(got));
    c.on("error", () => resolve(got));
    setTimeout(() => c.destroy(), 2000);
  });
  try {
    const ok = await ask(`127.0.0.1:${port}`);
    assert.match(ok, /^HTTP\/1\.1 200 Connection Established\r\n\r\nhello from the target$/);
    assert.match(await ask(`127.0.0.1:${port + 1}`), /^HTTP\/1\.1 403/);
    assert.match(await ask("example.com:443"), /^HTTP\/1\.1 403/);
    assert.deepEqual([...proxy.denied].sort(), [`127.0.0.1:${port + 1}`, "example.com"]);
  } finally {
    proxy.close();
    target.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Run `script` with sh in a harness jail around a new project; its output and the jail's report. */
async function inHarnessJail(script: string, opts: { web?: boolean; egress?: string[]; readOnly?: boolean; rw?: string[]; own?: string[] } = {}) {
  const root = tmp("harness-proj-");
  const spawned = jailSpawn({
    argv: ["sh", "-c", script], cwd: root, env: { PATH: process.env.PATH }, harness: "test",
    jail: { web: opts.web ?? false, ...(opts.egress ? { egress: opts.egress } : {}), ...(opts.rw ? { rw: opts.rw } : {}) },
    readOnlyProject: opts.readOnly === true,
    ...(opts.own ? { own: opts.own } : {}),
  });
  if ("error" in spawned) throw new Error(spawned.error);
  const child = spawn(spawned.file, spawned.args, { env: spawned.env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const code = await new Promise<number | null>((r) => child.on("close", r));
  return { root, out, code, report: spawned.done(), spawned };
}

test("a harness in the jail: web off reaches its API hosts through the proxy, nothing else", { skip: noJail }, async () => {
  const target = net.createServer((c) => c.end("api says hi"));
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  const port = (target.address() as net.AddressInfo).port;
  // The proxy runs outside: it reaches this machine's loopback, the jail does not.
  const connect = (to: string) =>
    `${JSON.stringify(process.execPath)} -e 'const n=require("net");const u=new URL(process.env.HTTPS_PROXY);` +
    `const c=n.connect(+u.port,u.hostname,()=>c.write("CONNECT ${to} HTTP/1.1\\r\\n\\r\\n"));` +
    `c.on("data",d=>process.stdout.write(d));c.on("error",e=>console.log(e.code))'`;
  try {
    const { out, report, spawned, root } = await inHarnessJail(
      `${connect(`127.0.0.1:${port}`)}; echo; ${connect("example.com:443")}; echo; ` +
      `${JSON.stringify(process.execPath)} -e 'require("net").connect(${port},"127.0.0.1").on("error",e=>console.log("direct",e.code))'`,
      { egress: [`127.0.0.1:${port}`] },
    );
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(spawned.network, "off");
    assert.deepEqual(spawned.egress, [`127.0.0.1:${port}`]);
    assert.match(out, /200 Connection Established\r\n\r\napi says hi/);
    assert.match(out, /403 Forbidden/);
    assert.match(out, /direct ECONNREFUSED/, "no way around the proxy");
    assert.deepEqual(report.denied, ["example.com"]);
    assert.match(report.note, /example\.com was refused/);
  } finally {
    target.close();
  }
});

test("a harness in the jail with the project read-only (r): nothing of yours can be changed, its own folder can", { skip: noJail }, async () => {
  const shared = tmp("harness-rw-");
  const own = tmp("harness-own-");
  const { out, root, code } = await inHarnessJail(
    `touch here.txt 2>/dev/null; echo $?; touch ${shared}/x 2>/dev/null; echo $?; touch ${own}/session 2>/dev/null; echo $?`,
    { readOnly: true, rw: [shared], own: [own] },
  );
  try {
    assert.equal(code, 0);
    assert.equal(out, "1\n1\n0\n", "the project and a declared rw folder are read-only; its sessions are not");
    assert.equal(fs.existsSync(path.join(root, "here.txt")), false);
    assert.ok(fs.existsSync(path.join(own, "session")));
  } finally {
    for (const dir of [root, shared, own]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("what a harness is told: the whole agent is jailed, its API is reachable with web off", { skip: noJail }, () => {
  const root = tmp("harness-proj-");
  try {
    const off = jailInstructionsFor({ cwd: root, jail: { web: false }, harness: "claude-code", shell: "Bash", suggest: "suggest_command" })!;
    assert.equal(off.web, false);
    assert.match(off.text, /You run whole in a sandbox/);
    assert.match(off.text, /no network except your own API/);
    assert.match(off.text, /call suggest_command so the user can run it/);
    assert.doesNotMatch(off.text, /Delegating to other agents/, "its own subagents run in the jail with it");
    const unknown = jailInstructionsFor({ cwd: root, jail: { web: false }, harness: "some-agent", suggest: "" })!;
    assert.match(unknown.text, /There is no network: only loopback/);
    assert.match(unknown.text, /give the user the command to run/);
    const ro = jailInstructionsFor({ cwd: root, jail: true, readOnlyProject: true, harness: "pi" })!;
    assert.match(ro.text, /^# Read-only mode \(a jail\)\n.*read-only: you cannot change the user's files/);
    assert.doesNotMatch(ro.text, /commits work/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
