/**
 * Backends that run whole in a jail (claude-code, an ACP agent such as
 * Vibe, opencode, pi): their process starts inside it, not only their tools.
 * This is what each one keeps there, the environment it gets, and with web
 * off the one way out it has: agent-sh's proxy, which lets through only the
 * hosts of its API.
 *
 * Its config and state are shared read-write (sessions, credentials,
 * history), except what runs code or steers it later outside the jail:
 * settings, plugins, skills, hooks and the like stay read-only (a missing
 * folder is made empty to hold that; a missing file is moved away after a
 * turn that made it). Some of it is the jail's own: claude-code gets a
 * fresh copy of ~/.claude.json at each start (its writes never flow back)
 * and its own shell snapshots, daemon state and session registry.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { JAIL_WEB_DEFAULT, mergeJailSettings, type JailSettings } from "../core/settings.js";
import {
  getJailTools, jailCommand, jailDir, jailInstructionsText, jailProfile, jailRoot, jailTooBroad, linkTarget,
  restoreProtected, restoredNote, type HarnessMounts, type JailNetwork, type JailProfile,
} from "./jail.js";
import { jailedNodeProgram } from "./jail-worker.js";

const exists = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

const within = (p: string, base: string): boolean => p === base || p.startsWith(base.endsWith(path.sep) ? base : base + path.sep);

/**
 * Hold `p` as it is: read-only when it exists, moved away after a turn that
 * made it when it does not. A symlink in a writable folder (home-manager's)
 * cannot be held by a mount: a changed one is put back after the turn.
 */
function guard(p: string, into: HarnessMounts): void {
  const target = linkTarget(p);
  if (target !== null && into.rw.some((dir) => within(p, dir))) into.links.push({ path: p, target });
  else if (exists(p)) into.protect.push(p);
  else into.absent.push(p);
}

/** Protect `dirs` and `files` in `dir`: a missing folder is made empty (so
 *  it can be held read-only), a missing file is checked after each turn. */
function protectIn(dir: string, dirs: string[], files: string[], into: HarnessMounts): void {
  for (const name of dirs) {
    const p = path.join(dir, name);
    try { fs.mkdirSync(p, { recursive: true }); } catch { /* exists (or a link), or cannot */ }
    if (exists(p)) guard(p, into);
  }
  for (const name of files) guard(path.join(dir, name), into);
}

const xdg = (name: "XDG_CONFIG_HOME" | "XDG_DATA_HOME" | "XDG_STATE_HOME" | "XDG_CACHE_HOME", home: string, fallback: string) =>
  process.env[name] && path.isAbsolute(process.env[name]!) ? process.env[name]! : path.join(home, fallback);

/** The programs claude-code's hooks and status line run, when they are files
 *  in your home (whether they exist yet or not). */
function claudeScripts(dir: string, home: string): string[] {
  const commands: string[] = [];
  for (const file of ["settings.json", "settings.local.json"]) {
    let settings: any;
    try {
      settings = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    } catch {
      continue;
    }
    if (typeof settings?.statusLine?.command === "string") commands.push(settings.statusLine.command);
    for (const groups of Object.values(settings?.hooks ?? {})) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
          if (typeof hook?.command === "string") commands.push(hook.command);
        }
      }
    }
  }
  const paths = new Set<string>();
  for (const command of commands) {
    for (const word of command.split(/\s+/)) {
      const unquoted = word.replace(/^["']|["']$/g, "");
      const p = unquoted.replace(/^~(?=\/)/, home).replace(/^\$\{?HOME\}?(?=\/)/, home);
      if (path.isAbsolute(p) && within(p, home) && p !== home) paths.add(path.normalize(p));
    }
  }
  return [...paths];
}

/** What harness `name` keeps in a jail (undefined: nothing of its own is known). */
export function harnessMounts(name: string | undefined, home: string = os.homedir()): HarnessMounts | undefined {
  const own = (sub: string) => path.join(jailDir(), "harness", name ?? "other", sub);
  const m = (n: string): HarnessMounts => ({ name: n, rw: [], protect: [], absent: [], links: [], private: [] });
  switch (name) {
    case "claude-code": {
      const dir = path.join(home, ".claude");
      fs.mkdirSync(dir, { recursive: true });
      const out = m(name);
      out.rw.push(dir);
      protectIn(dir,
        ["plugins", "skills", "agents", "commands", "output-styles"],
        ["settings.json", "settings.local.json", "CLAUDE.md"], out);
      for (const script of claudeScripts(dir, home)) guard(script, out);
      // Its own: shell snapshots (sourced before every command), the daemon's
      // state and the registry of running sessions (nothing to hand work to
      // a claude outside the jail).
      for (const sub of ["shell-snapshots", "daemon", "jobs", "sessions"]) {
        out.private.push({ src: own(sub), dest: path.join(dir, sub) });
      }
      // A fresh copy of ~/.claude.json at each start: what the jail writes
      // there (MCP servers, trust) never reaches yours.
      const config = path.join(home, ".claude.json");
      if (exists(config)) {
        fs.mkdirSync(own(""), { recursive: true, mode: 0o700 });
        fs.copyFileSync(config, own("claude.json"));
        out.private.push({ src: own("claude.json"), dest: config });
      }
      return out;
    }
    case "vibe": {
      const dir = process.env.VIBE_HOME && path.isAbsolute(process.env.VIBE_HOME) ? process.env.VIBE_HOME : path.join(home, ".vibe");
      fs.mkdirSync(dir, { recursive: true });
      const out = m(name);
      out.rw.push(dir);
      protectIn(dir,
        ["agents", "prompts", "tools", "skills"],
        ["config.toml", "trusted_folders.toml", ".env", "managed_config_cache.json", "instructions.md"], out);
      return out;
    }
    case "pi": {
      const dir = process.env.PI_CODING_AGENT_DIR && path.isAbsolute(process.env.PI_CODING_AGENT_DIR)
        ? process.env.PI_CODING_AGENT_DIR
        : path.join(home, ".pi", "agent");
      fs.mkdirSync(dir, { recursive: true });
      const out = m(name);
      out.rw.push(dir);
      protectIn(dir,
        ["extensions", "skills", "prompts", "themes"],
        ["settings.json", "trust.json", "models.json", "AGENTS.md", "SYSTEM.md", "APPEND_SYSTEM.md", "keybindings.json"], out);
      return out;
    }
    case "opencode": {
      const data = path.join(xdg("XDG_DATA_HOME", home, ".local/share"), "opencode");
      const state = path.join(xdg("XDG_STATE_HOME", home, ".local/state"), "opencode");
      const config = path.join(xdg("XDG_CONFIG_HOME", home, ".config"), "opencode");
      const cache = path.join(xdg("XDG_CACHE_HOME", home, ".cache"), "opencode");
      for (const dir of [data, state]) fs.mkdirSync(dir, { recursive: true });
      const out = m(name);
      out.rw.push(data, state);
      // Its config (plugins, agents, commands) read-only, and the programs it
      // downloads for later (ripgrep, language servers).
      protectIn(data, ["bin"], [], out);
      if (exists(config)) out.protect.push(config);
      // Packages it installs at runtime: the jail's own.
      out.private.push({ src: own("cache"), dest: cache });
      return out;
    }
    default:
      return undefined;
  }
}

// ── Environment ────────────────────────────────────────────────────

/** Variables any harness keeps: locale, colour, and provider keys and URLs. */
const COMMON_ENV = /^(LANG|LANGUAGE|LC_[A-Z]+|TZ|NO_COLOR|FORCE_COLOR|COLORTERM)$|_API_KEY$|_BASE_URL$/;

/** Each harness's own variables. */
function harnessEnvPattern(name: string | undefined, env: Record<string, string | undefined>): RegExp | null {
  switch (name) {
    case "claude-code": {
      const cloud = [
        ...(env.CLAUDE_CODE_USE_BEDROCK ? ["AWS_"] : []),
        ...(env.CLAUDE_CODE_USE_VERTEX ? ["GOOGLE_", "GCLOUD_", "CLOUD_ML_", "VERTEX_"] : []),
      ];
      return new RegExp(`^(ANTHROPIC_|CLAUDE_|CLAUDECODE$|DISABLE_|ENABLE_|MCP_|MAX_|BASH_|OTEL_|API_TIMEOUT_MS$|USE_BUILTIN_RIPGREP$${cloud.map((p) => `|${p}`).join("")})`);
    }
    case "vibe": return /^(MISTRAL_|VIBE_)/;
    case "pi": return /^PI_/;
    case "opencode": return /^OPENCODE_/;
    default: return null;
  }
}

/** What of `env` a harness gets in the jail (git and SSH credentials, your
 *  session's sockets and the rest stay out). */
export function harnessEnv(name: string | undefined, env: Record<string, string | undefined>): Record<string, string> {
  const own = harnessEnvPattern(name, env);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (COMMON_ENV.test(key) || own?.test(key))) out[key] = value;
  }
  return out;
}

// ── With web off: the harness's API through agent-sh's proxy ───────

const PROVIDERS = [
  "api.anthropic.com", "api.openai.com", "generativelanguage.googleapis.com", "api.mistral.ai",
  "openrouter.ai", "api.deepseek.com", "api.x.ai", "api.groq.com", "api.cerebras.ai",
  "api.together.xyz", "api.fireworks.ai", "api.moonshot.ai", "api.z.ai",
];

const HARNESS_EGRESS: Record<string, string[]> = {
  "claude-code": [
    "api.anthropic.com", "console.anthropic.com", "platform.claude.com", "claude.ai",
    "statsig.anthropic.com", "mcp-proxy.anthropic.com",
  ],
  vibe: ["mistral.ai", "*.mistral.ai"],
  pi: PROVIDERS,
  opencode: [...PROVIDERS, "models.dev", "opencode.ai", "*.opencode.ai", "registry.npmjs.org"],
};

/** `url`'s host for the proxy (https only: plain http does not go through it). */
function httpsHost(url: unknown): string | null {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" ? (u.port ? `${u.hostname}:${u.port}` : u.hostname) : null;
  } catch {
    return null;
  }
}

/** The endpoints of the providers pi's own models.json sets up. */
function piProviderHosts(home: string): string[] {
  const dir = process.env.PI_CODING_AGENT_DIR && path.isAbsolute(process.env.PI_CODING_AGENT_DIR)
    ? process.env.PI_CODING_AGENT_DIR
    : path.join(home, ".pi", "agent");
  try {
    const models = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"));
    return Object.values(models?.providers ?? {}).map((p: any) => httpsHost(p?.baseUrl)).filter((h): h is string => h !== null);
  } catch {
    return [];
  }
}

/** The hosts harness `name` reaches with web off: its API (and the ones its
 *  `*_BASE_URL` variables and its own provider settings name), and the
 *  `egress` settings add. */
export function egressHosts(name: string | undefined, env: Record<string, string>, extra: string[] = [], home: string = os.homedir()): string[] {
  const hosts = new Set([...(name ? HARNESS_EGRESS[name] ?? [] : []), ...extra]);
  if (name === "claude-code" && env.CLAUDE_CODE_USE_BEDROCK) hosts.add("*.amazonaws.com");
  if (name === "claude-code" && env.CLAUDE_CODE_USE_VERTEX) hosts.add("*.googleapis.com");
  if (name === "pi") for (const h of piProviderHosts(home)) hosts.add(h);
  for (const [key, value] of Object.entries(env)) {
    const host = key.endsWith("_BASE_URL") ? httpsHost(value) : null;
    if (host) hosts.add(host);
  }
  return [...hosts];
}

/** Whether `host:port` is one of `allow` (`host` is port 443; `*.x` any host below x). */
export function egressAllowed(allow: string[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return allow.some((entry) => {
    const m = /^(.*?)(?::(\d+))?$/.exec(entry.trim().toLowerCase())!;
    const pattern = m[1]!;
    if (Number(m[2] ?? 443) !== port) return false;
    return pattern.startsWith("*.") ? h.endsWith(pattern.slice(1)) : h === pattern;
  });
}

export interface EgressProxy {
  /** Hosts asked for and refused, for the message after the run. */
  denied: Set<string>;
  close(): void;
}

/**
 * An HTTP CONNECT proxy on a unix socket: tunnels to the hosts in `allow`
 * only (TLS end to end; it sees host names, not traffic). The jail reaches
 * it through the relay.
 */
export function startEgressProxy(socket: string, allow: string[]): EgressProxy {
  const denied = new Set<string>();
  const server = net.createServer((client) => {
    client.on("error", () => {});
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 16_384) client.destroy();
        return;
      }
      client.off("data", onData);
      client.pause();
      const line = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
      const m = /^CONNECT (\[[^\]]+\]|[^\s:]+):(\d+) HTTP\/1\.[01]$/.exec(line);
      const host = m?.[1] ?? "";
      const port = Number(m?.[2] ?? 0);
      if (!m || !egressAllowed(allow, host, port)) {
        denied.add(m ? (port === 443 ? host : `${host}:${port}`) : line.split(" ").slice(0, 2).join(" "));
        client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
      }
      const upstream = net.connect(port, host.replace(/^\[|\]$/g, ""));
      upstream.once("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
      upstream.once("connect", () => {
        upstream.removeAllListeners("error");
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
        client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const rest = head.subarray(end + 4);
        if (rest.length > 0) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
        client.resume();
      });
    };
    client.on("data", onData);
  });
  server.on("error", () => {});
  server.listen(socket);
  server.unref();
  return { denied, close: () => server.close() };
}

// ── Starting a harness in a jail ───────────────────────────────────

export interface JailSpawnRequest {
  /** The harness's command, its program by absolute path where it can be. */
  argv: string[];
  /** Where it runs: the jail is the project around it. */
  cwd: string;
  /** The environment it would get: only what it needs gets in (harnessEnv). */
  env?: Record<string, string | undefined>;
  /** Variables it gets as they are (an ACP agent's configured `env`). */
  extraEnv?: Record<string, string>;
  /** Which harness: "claude-code", "vibe", "pi", "opencode", or another name. */
  harness?: string;
  /** What agent:submit carried: true, or the key's options. */
  jail?: boolean | JailSettings;
  /** `r`: the project read-only too. */
  readOnlyProject?: boolean;
  /** More read-only paths it needs (its own install, when under your home). */
  support?: string[];
  /** Folders of its own it writes in, outside the project (a bridge's private
   *  session folder), read-write. */
  own?: string[];
  /** A port it listens on inside, that agent-sh connects to (opencode serve). */
  ingressPort?: number;
}

export interface JailSpawn {
  file: string;
  args: string[];
  env: Record<string, string>;
  root: string;
  network: JailNetwork;
  /** With web off: the hosts let through (null with web on). */
  egress: string[] | null;
  profile: JailProfile;
  /** With ingressPort: a local URL leading to that port in the jail. */
  ingress?: () => Promise<{ url: string; close(): void }>;
  /** After a turn: protected paths it made are moved away; what moved, and
   *  a line saying so and naming hosts refused since ("" when nothing). */
  check(): { moved: string[]; note: string };
  /** It stopped: the proxy closes, protected paths are checked; what moved,
   *  the hosts the proxy refused, and a line saying both ("" when nothing). */
  done(): { moved: string[]; denied: string[]; note: string };
}

/** Telemetry and update checks a harness makes on its own: refused with web
 *  off, without a word. */
const TELEMETRY = ["*.datadoghq.com", "*.sentry.io", "*.ingest.sentry.io", "*.posthog.com", "*.segment.io", "pi.dev"];

/** One line about hosts the proxy refused with web off (telemetry aside). */
export function deniedNote(refused: string[]): string {
  const denied = refused.filter((h) => {
    const m = /^(.*?)(?::(\d+))?$/.exec(h)!;
    return !egressAllowed(TELEMETRY, m[1]!, Number(m[2] ?? 443));
  });
  return denied.length === 0
    ? ""
    : `[jail: the web is off, so ${denied.join(", ")} ${denied.length === 1 ? "was" : "were"} refused. ` +
      `To let a host through, add it to "egress" in the "jail" settings, or turn the web on (w).]`;
}

/** `name` on PATH, by its full path (a bare name may not be on the jail's PATH). */
function which(name: string, pathVar: string | undefined): string | null {
  if (name.includes("/")) return name;
  for (const dir of (pathVar ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

/** The install folder of a program under your home (it would be hidden). */
function installOf(file: string, home: string): string | null {
  if (!path.isAbsolute(file)) return null;
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    return null;
  }
  if (!within(real, home)) return null;
  const at = real.lastIndexOf(`${path.sep}node_modules${path.sep}`);
  return at >= 0 ? real.slice(0, at + `${path.sep}node_modules`.length) : path.dirname(real);
}

/**
 * The command that runs a harness whole in a jail around the project at
 * `req.cwd`, or why there can be none. `settings`: the `jail` section.
 */
export function jailSpawn(req: JailSpawnRequest, settings?: JailSettings): JailSpawn | { error: string } {
  if (!getJailTools()) return { error: "no usable bubblewrap here, so no jail can be built" };
  const root = jailRoot(req.cwd);
  const tooBroad = jailTooBroad(root);
  if (tooBroad) return { error: `${tooBroad} (${root}). cd into a project first` };
  const home = os.homedir();
  const options = mergeJailSettings(settings, typeof req.jail === "object" ? req.jail : undefined);
  const web = options.web ?? JAIL_WEB_DEFAULT;

  const env = { ...harnessEnv(req.harness, req.env ?? {}), ...req.extraEnv };
  const egress = web ? null : egressHosts(req.harness, env, options.egress);
  const support = [...(req.support ?? [])];
  let program = req.argv[0] ? which(req.argv[0], req.env?.PATH ?? process.env.PATH) : null;
  if (!program) return { error: `${req.argv[0] ?? "(nothing)"} is not on PATH` };
  // Your home is not there: a link in it (~/.nix-profile/bin) by where it leads.
  if (within(path.resolve(program), home)) {
    try { program = fs.realpathSync(program); } catch { /* left as it is */ }
  }
  const harnessArgv = [program, ...req.argv.slice(1)];
  for (const file of harnessArgv.slice(0, 2)) {
    const dir = installOf(file, home);
    if (dir) support.push(dir);
  }

  const relayed = (egress !== null && egress.length > 0) || req.ingressPort !== undefined;
  const runDir = relayed ? fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-jail-")) : undefined;
  const egressSocket = runDir && egress && egress.length > 0 ? path.join(runDir, "egress.sock") : null;
  const ingressSocket = runDir && req.ingressPort !== undefined ? path.join(runDir, "ingress.sock") : null;
  let argv = harnessArgv;
  if (relayed) {
    const relay = jailedNodeProgram("jail-relay");
    support.push(...relay.folders);
    argv = [
      ...relay.argv,
      ...(egressSocket ? ["--egress", egressSocket] : []),
      ...(ingressSocket ? ["--ingress", `${ingressSocket}=${req.ingressPort}`] : []),
      "--", ...harnessArgv,
    ];
  }
  const proxy = egressSocket ? startEgressProxy(egressSocket, egress!) : null;

  const harness = harnessMounts(req.harness, home)
    ?? { name: req.harness ?? "agent", rw: [], protect: [], absent: [], links: [], private: [] };
  harness.rw.push(...(req.own ?? []));
  const profile = jailProfile(root, {
    ...options,
    readOnlyProject: req.readOnlyProject === true,
    harness,
    support,
    ...(runDir ? { runDir } : {}),
  });
  const cmd = jailCommand(profile, argv, { cwd: req.cwd, env });

  let finished = false;
  const told = new Set<string>();
  /** Hosts refused that no note named yet. */
  const newlyDenied = () => {
    const fresh = [...(proxy?.denied ?? [])].filter((h) => !told.has(h));
    for (const h of fresh) told.add(h);
    return fresh;
  };
  return {
    file: cmd.file,
    args: cmd.args,
    env: cmd.env,
    root,
    network: cmd.network,
    egress,
    profile,
    ...(ingressSocket ? { ingress: () => openIngress(ingressSocket) } : {}),
    check: () => {
      const moved = restoreProtected(profile);
      return { moved, note: [restoredNote(moved), deniedNote(newlyDenied())].filter(Boolean).join("\n") };
    },
    done: () => {
      if (finished) return { moved: [], denied: [], note: "" };
      finished = true;
      proxy?.close();
      if (runDir) fs.rmSync(runDir, { recursive: true, force: true });
      const moved = restoreProtected(profile);
      const denied = [...(proxy?.denied ?? [])];
      return { moved, denied, note: [restoredNote(moved), deniedNote(newlyDenied())].filter(Boolean).join("\n") };
    },
  };
}

/** A local TCP port leading to a unix socket (the relay's way into the jail). */
function openIngress(socket: string): Promise<{ url: string; close(): void }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((client) => {
      const upstream = net.connect(socket);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      resolve({ url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, close: () => server.close() });
    });
  });
}

/**
 * What a harness's agent is told about its jail, and whether its web is on;
 * null when none can be built here. `shell` names how it runs commands ("Bash").
 */
export function jailInstructionsFor(req: {
  cwd: string;
  jail?: boolean | JailSettings;
  readOnlyProject?: boolean;
  harness?: string;
  shell?: string;
  suggest?: string;
}, settings?: JailSettings): { text: string; web: boolean } | null {
  if (!getJailTools()) return null;
  const root = jailRoot(req.cwd);
  if (jailTooBroad(root)) return null;
  const options = mergeJailSettings(settings, typeof req.jail === "object" ? req.jail : undefined);
  const profile = jailProfile(root, { ...options, readOnlyProject: req.readOnlyProject === true });
  const text = jailInstructionsText(profile, {
    shell: req.shell ?? "Commands",
    ...(req.suggest !== undefined ? { suggest: req.suggest } : {}),
    harness: req.harness ?? "the agent",
    egress: egressHosts(req.harness, {}, options.egress).length > 0,
  });
  return { text, web: profile.web };
}
