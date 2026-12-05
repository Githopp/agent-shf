/**
 * The jail (agent mode option `jail`): a bubblewrap sandbox built from an
 * empty root, so the agent reaches only what is added back.
 *
 * - Read-only: /nix, /etc, /usr, /bin (and the other system folders that
 *   exist), /run/current-system. Everything else is absent: your home,
 *   /run/user/$UID (the session D-Bus, systemd --user, gpg-agent), /run/dbus,
 *   /run/secrets, the host's /tmp.
 * - Home starts empty (a tmpfs). Added back: the project read-write, nix's
 *   own cache for jailed runs (~/.agent-sh/jail/home/.cache/nix, never yours:
 *   nix trusts that cache unchecked), ~/.config/nix, ~/.gitconfig and
 *   ~/.config/git read-only, the paths you declare (rw, ro), and a harness's
 *   own folders when a whole agent runs inside.
 * - Files in the project that run code later, outside the jail (.git/config,
 *   .git/hooks, agent hook settings), stay read-only. One that is missing
 *   cannot be mounted over without creating it in your project, so it is
 *   restored after the run instead: anything that appears there is moved to
 *   ~/.agent-sh/jail/quarantine (restoreProtected).
 * - The network is always the jail's own: web off is loopback only, web on
 *   goes out through pasta (no port is forwarded either way, the host's
 *   loopback is not mapped in, and the host's own addresses on its other
 *   interfaces, a VPN's say, are routed nowhere: pasta would reach the host's
 *   services there). Without pasta, web on shares the host's network,
 *   abstract sockets (X11) included.
 * - The nix daemon's socket stays, so `nix run nixpkgs#<tool>` works, web
 *   off too: the daemon fetches. `nix: false` hides the socket.
 * - /dev/kvm for VMs (`kvm`, on when it exists).
 *
 * jailCommand() builds the argv for one command or a whole harness process;
 * the profile is built at run time, since the project, the declared paths
 * and web change while agent-sh runs.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { CONFIG_DIR, JAIL_WEB_DEFAULT, type JailSettings } from "../core/settings.js";

// ── The project ────────────────────────────────────────────────────

/** The project a jailed run may change: the git work tree around `cwd`, else `cwd`. */
export function jailRoot(cwd: string): string {
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 5_000 });
  const top = git.status === 0 ? git.stdout.trim() : "";
  return realpathOr(top || cwd);
}

/** Why `root` cannot be a jail (it holds the whole system or home), or null. */
export function jailTooBroad(root: string, home: string = os.homedir()): string | null {
  const real = realpathOr(root);
  if (real === "/") return "the jail would be the whole filesystem";
  if (real === realpathOr(home)) return "the jail would be your whole home directory";
  return null;
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Where `target` really is: symlinks in its existing part are followed (a
 * link inside the project may point out of it), the rest is kept as named.
 */
export function resolveReal(target: string): string {
  let existing = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(target);
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/** `target` (absolute) is the jail root or inside it, after following symlinks. */
export function insideJail(target: string, root: string): boolean {
  const real = resolveReal(target);
  const base = realpathOr(root);
  return within(real, base);
}

function within(p: string, base: string): boolean {
  return p === base || p.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

// ── Options and the profile ────────────────────────────────────────

/** What a jail reaches besides the project: settings `jail`, with a key's
 *  own `jail: {…}` on top (see JailSettings). nix off hides the daemon's
 *  socket; with web off too, nothing in the jail reaches a network. */
export type JailOptions = JailSettings;

/** A jailed run: the project, and what else the jail reaches. */
export interface JailRun {
  root: string;
  options?: JailOptions;
}

/** Web is on in a jail unless settings say otherwise (the owner's choice). */
export { JAIL_WEB_DEFAULT };

/** A harness run whole inside the jail: the folders it keeps. */
export interface HarnessMounts {
  /** For messages: "claude-code". */
  name: string;
  /** Its own config and state, read-write (paths that do not exist are skipped). */
  rw: string[];
  /** Inside those: what runs code later, outside the jail, read-only. */
  protect: string[];
  /** Protected files that do not exist yet: moved away after the run if it made them. */
  absent: string[];
  /** Protected symlinks (home-manager's, say): a mount cannot hold a link, so
   *  one that was changed is put back after the run. */
  links: ProtectedLink[];
  /** Jail-only copies: `src` (in ~/.agent-sh/jail) bound read-write at `dest`. */
  private: Array<{ src: string; dest: string }>;
}

/** Everything one jail is built from. */
export interface JailProfile {
  root: string;
  home: string;
  user: string;
  web: boolean;
  kvm: boolean;
  nix: boolean;
  rw: string[];
  ro: string[];
  /** Read-only paths agent-sh itself needs in there (node, its own files,
   *  skills), bound when the jail does not show them already. */
  support: string[];
  /** Declared paths that do not exist: left out (the mode card says so). */
  missing: string[];
  /** The project is read-only too (`r` for a harness run whole in the jail). */
  readOnlyProject: boolean;
  harness?: HarnessMounts;
  /** A folder of this jail's own (its sockets), bound read-write where it is. */
  runDir?: string;
  /** Protected paths: made read-only (present), restored after each run
   *  (absent), or put back as the links they were (links). */
  protect: ProjectProtection;
}

/** A protected symlink and where it pointed. */
export interface ProtectedLink {
  path: string;
  target: string;
}

export interface ProjectProtection {
  present: string[];
  absent: string[];
  links: ProtectedLink[];
}

/** Where `p` points when it is a symlink, else null. */
export function linkTarget(p: string): string | null {
  try {
    return fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : null;
  } catch {
    return null;
  }
}

/** Where agent-sh keeps what jailed runs own. */
export function jailDir(): string {
  return path.join(CONFIG_DIR, "jail");
}

/** Nix's cache for jailed runs (theirs, not yours), at ~/.cache/nix inside. */
export function jailNixCache(): string {
  return path.join(jailDir(), "home", ".cache", "nix");
}

function expandHome(p: string, home: string): string {
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

/**
 * Files in a project that run code later, outside the jail: git's config and
 * hooks (your prompt runs git in the project), and the settings of agent
 * harnesses that hold hooks, MCP servers or plugins. The directories are
 * protected whole.
 */
export const PROJECT_PROTECTED: readonly string[] = [
  ".git/config", ".git/config.worktree", ".git/hooks",
  ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks", ".mcp.json",
  "opencode.json", "opencode.jsonc", ".opencode",
  ".pi", ".vibe",
];

/** Why changing `target` (absolute) is refused in a jail around `root`: it is
 *  one of the project's protected paths (or inside one), else null. */
export function protectedPath(target: string, root: string): string | null {
  const real = resolveReal(target);
  const base = realpathOr(root);
  if (!within(real, base)) return null;
  const rel = path.relative(base, real).split(path.sep).join("/");
  const hit = [...PROJECT_PROTECTED, ".git"].find((p) =>
    p === ".git" ? rel === ".git" && !fs.statSync(path.join(base, ".git"), { throwIfNoEntry: false })?.isDirectory()
      : rel === p || rel.startsWith(p + "/"));
  if (hit) return rel;
  return /^\.git\/modules\/[^/]+\/(config|hooks)(\/|$)/.test(rel) ? rel : null;
}

/** The protected paths of the project at `root`, split by whether they exist
 *  (and are links). */
export function projectProtection(root: string): ProjectProtection {
  const present: string[] = [];
  const absent: string[] = [];
  const links: ProtectedLink[] = [];
  const dotGit = path.join(root, ".git");
  let gitKind: "dir" | "file" | "link" | null = null;
  try {
    const st = fs.lstatSync(dotGit);
    gitKind = st.isDirectory() ? "dir" : st.isFile() ? "file" : st.isSymbolicLink() ? "link" : null;
  } catch { /* no repository */ }

  if (gitKind === "link") {
    links.push({ path: dotGit, target: fs.readlinkSync(dotGit) });
  } else if (gitKind === "file") {
    // A linked work tree: `.git` names the git dir (outside the project, so
    // not writable); the file itself must not be pointed elsewhere.
    present.push(dotGit);
  } else if (gitKind === null) {
    // A repository the agent creates here is checked after the run.
    absent.push(dotGit);
  } else {
    // A missing hooks folder is created empty (git does at init; it shows in
    // no status), so it can be made read-only like any other.
    try { fs.mkdirSync(path.join(dotGit, "hooks")); } catch { /* exists, or cannot */ }
    // Submodules keep their own config and hooks.
    try {
      for (const name of fs.readdirSync(path.join(dotGit, "modules"))) {
        for (const leaf of ["config", "hooks"]) {
          const p = path.join(dotGit, "modules", name, leaf);
          const target = linkTarget(p);
          if (target !== null) links.push({ path: p, target });
          else if (fs.existsSync(p)) present.push(p);
        }
      }
    } catch { /* no submodules */ }
  }

  for (const rel of PROJECT_PROTECTED) {
    if (rel.startsWith(".git/") && gitKind !== "dir") continue;
    const p = path.join(root, rel);
    const target = linkTarget(p);
    if (target !== null) links.push({ path: p, target });
    else if (exists(p)) present.push(p);
    else if (rel !== ".git/config.worktree") absent.push(p);
  }
  return { present, absent, links };
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** The profile for a jail around project `root`. */
export function jailProfile(root: string, opts: JailOptions & {
  readOnlyProject?: boolean;
  harness?: HarnessMounts;
  support?: string[];
  runDir?: string;
  home?: string;
  user?: string;
} = {}): JailProfile {
  const home = opts.home ?? os.homedir();
  const missing: string[] = [];
  const resolve = (list: string[] | undefined): string[] => (list ?? []).flatMap((raw) => {
    const p = path.resolve(expandHome(raw, home));
    if (exists(p)) return [p];
    missing.push(raw);
    return [];
  });
  return {
    root: realpathOr(root),
    home,
    user: opts.user ?? safeUser(),
    web: opts.web ?? JAIL_WEB_DEFAULT,
    kvm: opts.kvm ?? fs.existsSync("/dev/kvm"),
    nix: opts.nix ?? true,
    rw: resolve(opts.rw),
    ro: resolve(opts.ro),
    support: (opts.support ?? []).filter(exists),
    missing,
    readOnlyProject: opts.readOnlyProject === true,
    ...(opts.harness ? { harness: opts.harness } : {}),
    ...(opts.runDir ? { runDir: opts.runDir } : {}),
    protect: projectProtection(realpathOr(root)),
  };
}

function safeUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? "user";
  }
}

// ── The tools it needs ─────────────────────────────────────────────

function executable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(name: string, envVar?: string): string | null {
  const candidates = [
    envVar ? process.env[envVar] : undefined,
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, name)),
    `/run/current-system/sw/bin/${name}`,
    `/usr/bin/${name}`,
    `/usr/local/bin/${name}`,
  ];
  return candidates.find((p): p is string => !!p && executable(p)) ?? null;
}

/** bubblewrap and pasta, as found (null: missing or unusable). */
export interface JailTools {
  bwrap: string;
  pasta: string | null;
  /** `ip` and a shell, to route the host's own addresses nowhere under pasta. */
  ip?: string | null;
  sh?: string | null;
}

let tools: JailTools | null | undefined;

/**
 * Whether a jail can be built here: bubblewrap that runs an empty root with
 * its own namespaces, and pasta for web on. Probed once.
 */
export function getJailTools(): JailTools | null {
  if (tools !== undefined) return tools;
  const bwrap = findOnPath("bwrap", "SBX_BWRAP");
  const pasta = findOnPath("pasta", "SBX_PASTA");
  tools = null;
  if (bwrap) {
    const probe = jailProfile(os.tmpdir(), { web: false, kvm: false, rw: [], ro: [] });
    const cmd = jailCommand(probe, ["true"], { cwd: probe.root, tools: { bwrap, pasta: null } });
    const r = spawnSync(cmd.file, cmd.args, { env: cmd.env, timeout: 10_000, stdio: "ignore" });
    if (r.status === 0) tools = { bwrap, pasta, ip: findOnPath("ip"), sh: findOnPath("sh") };
  }
  return tools;
}

/** For tests: probe again. */
export function resetJailTools(): void {
  tools = undefined;
}

// ── The command ────────────────────────────────────────────────────

/** How a jailed process reaches the network. */
export type JailNetwork = "off" | "pasta" | "host";

export interface JailCommand {
  file: string;
  args: string[];
  /** The whole environment of the jailed process (nothing else leaks in). */
  env: Record<string, string>;
  network: JailNetwork;
  /** Under pasta: the host's own addresses are routed nowhere (needs `ip`). */
  hostGuarded: boolean;
}

/** This machine's own addresses (not loopback, not link-local), as routes. */
function hostAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flat().flatMap((nic) => {
    if (!nic || nic.internal) return [];
    if (nic.family === "IPv6" && /^fe[89ab]/i.test(nic.address)) return [];
    return [`${nic.address}/${nic.family === "IPv6" ? 128 : 32}`];
  });
}

/** Run inside pasta's namespace (where it is root): route each address
 *  before `--` nowhere, then exec the rest (bwrap, which drops that power). */
const GUARD_SCRIPT =
  'ip=$1; shift; while [ "$1" != "--" ]; do case "$1" in *:*) "$ip" -6 route add blackhole "$1" ;; ' +
  '*) "$ip" route add blackhole "$1" ;; esac 2>/dev/null; shift; done; shift; exec "$@"';

/** The address pasta answers DNS on inside the jail. */
const JAIL_DNS = "169.254.1.1";

/** System folders added back read-only when they exist (symlinks stay symlinks). */
const SYSTEM_RO = ["/nix", "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/opt", "/run/current-system"];

/** Host environment a jailed process keeps; the rest is dropped. */
const ENV_KEEP = [
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_COLLATE", "LC_NUMERIC", "LC_TIME",
  "TZ", "TZDIR", "LOCALE_ARCHIVE", "NIX_PATH", "SSL_CERT_FILE", "NIX_SSL_CERT_FILE", "SSL_CERT_DIR",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "COLORTERM",
];

/**
 * PATH inside: your PATH's entries that the jail can see (a profile under
 * your home that links into /nix/store is followed there), then the system's.
 */
export function jailPath(hostPath: string, home: string, user: string): string {
  const visible = (dir: string) => ["/nix/", "/run/current-system/", "/etc/", "/usr/", "/bin", "/sbin", "/opt/"]
    .some((prefix) => dir === prefix.replace(/\/$/, "") || dir.startsWith(prefix));
  const out: string[] = [];
  const add = (dir: string) => { if (dir && !out.includes(dir)) out.push(dir); };
  for (const entry of hostPath.split(path.delimiter)) {
    if (!entry) continue;
    if (within(entry, home)) {
      const real = realpathOr(entry);
      if (real.startsWith("/nix/store/") && fs.existsSync(real)) add(real);
    } else if (visible(entry) && fs.existsSync(entry)) {
      add(entry);
    }
  }
  for (const dir of ["/run/current-system/sw/bin", `/etc/profiles/per-user/${user}/bin`, "/nix/var/nix/profiles/default/bin", "/usr/local/bin", "/usr/bin", "/bin"]) {
    if (fs.existsSync(dir)) add(dir);
  }
  return out.join(path.delimiter);
}

/** A file holding `nameserver <JAIL_DNS>`, to bind over the jail's resolv.conf. */
function resolvConf(): string {
  const file = path.join(jailDir(), "resolv.conf");
  const text = `nameserver ${JAIL_DNS}\n`;
  try {
    if (fs.readFileSync(file, "utf8") === text) return file;
  } catch { /* write it */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const depth = (p: string) => p.split(path.sep).filter(Boolean).length;

/**
 * nix resolves `nixpkgs#…` through the global flake registry, which it
 * downloads (the jail's own cache has none at first). Yours is kept as a
 * store path: the jail's nix reads that one, so web off resolves too.
 */
function nixConfig(home: string, web: boolean): string | undefined {
  const lines = [process.env.NIX_CONFIG];
  const registry = realpathOr(path.join(home, ".cache", "nix", "flake-registry.json"));
  if (registry.startsWith("/nix/store/") && fs.existsSync(registry)) lines.push(`flake-registry = ${registry}`);
  // Without a network nix thinks it is offline and stops substituting: the
  // daemon would build everything from source. It has the network, so keep
  // substitutes on (unless you turned them off yourself).
  if (!web && !substitutesOff(home)) lines.push("substitute = true");
  const text = lines.filter(Boolean).join("\n");
  return text || undefined;
}

function substitutesOff(home: string): boolean {
  return ["/etc/nix/nix.conf", path.join(home, ".config", "nix", "nix.conf")].some((file) => {
    try {
      return /^\s*substitute\s*=\s*false\b/m.test(fs.readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  });
}

/**
 * The argv that runs `argv` in the jail `profile` describes: bwrap, inside
 * pasta for web on. `env` adds to the short list of host variables kept (a
 * harness's API key); `cwd` must be inside the project.
 */
export function jailCommand(
  profile: JailProfile,
  argv: string[],
  opts: { cwd: string; env?: Record<string, string>; term?: string; tools?: JailTools },
): JailCommand {
  const found = opts.tools ?? getJailTools();
  if (!found) throw new Error("no usable bubblewrap: a jail cannot be built here");
  const { home } = profile;
  const network: JailNetwork = !profile.web ? "off" : found.pasta ? "pasta" : "host";
  const args: string[] = [
    "--unshare-all",
    // Under pasta bwrap starts as root of pasta's user namespace: a nested
    // one maps your ids back. (Elsewhere bwrap keeps them already, and a
    // setuid bwrap could not make one.)
    ...(network === "pasta" && typeof process.getuid === "function"
      ? ["--unshare-user", "--uid", String(process.getuid()), "--gid", String(process.getgid!())]
      : []),
    ...(network === "off" ? [] : ["--share-net"]),
    "--die-with-parent",
    "--new-session",
  ];

  // The system, read-only.
  for (const dir of SYSTEM_RO) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) args.push("--symlink", fs.readlinkSync(dir), dir);
    else args.push("--ro-bind", dir, dir);
  }
  if (!profile.nix) args.push("--tmpfs", "/nix/var/nix/daemon-socket");
  args.push("--proc", "/proc", "--dev", "/dev");
  if (profile.kvm && fs.existsSync("/dev/kvm")) args.push("--dev-bind", "/dev/kvm", "/dev/kvm");

  // Private scratch space, and an empty home.
  for (const dir of ["/tmp", "/var/tmp", home].sort((a, b) => depth(a) - depth(b))) args.push("--tmpfs", dir);

  // What is added back, parents before what lies inside them.
  const binds: Array<{ kind: "rw" | "ro"; src: string; dest: string }> = [];
  // Read-only (r): nothing of yours is written, the `rw` folders included.
  binds.push({ kind: profile.readOnlyProject ? "ro" : "rw", src: profile.root, dest: profile.root });
  for (const p of profile.rw) binds.push({ kind: profile.readOnlyProject ? "ro" : "rw", src: p, dest: p });
  for (const p of profile.ro) binds.push({ kind: "ro", src: p, dest: p });
  const shown = (p: string) => [...SYSTEM_RO, profile.root, ...profile.rw, ...profile.ro].some((dir) => within(p, dir));
  for (const p of profile.support) if (!shown(p)) binds.push({ kind: "ro", src: p, dest: p });
  const nixCache = jailNixCache();
  fs.mkdirSync(nixCache, { recursive: true });
  binds.push({ kind: "rw", src: nixCache, dest: path.join(home, ".cache", "nix") });
  for (const rel of [".config/nix", ".gitconfig", ".config/git"]) {
    const p = path.join(home, rel);
    if (exists(p)) binds.push({ kind: "ro", src: p, dest: p });
  }
  for (const p of profile.harness?.rw ?? []) if (exists(p)) binds.push({ kind: "rw", src: p, dest: p });
  for (const { src, dest } of profile.harness?.private ?? []) {
    if (!exists(src)) fs.mkdirSync(src, { recursive: true, mode: 0o700 });
    binds.push({ kind: "rw", src, dest });
  }
  if (profile.runDir) binds.push({ kind: "rw", src: profile.runDir, dest: profile.runDir });
  binds.sort((a, b) => depth(a.dest) - depth(b.dest));
  for (const b of binds) args.push(b.kind === "rw" ? "--bind" : "--ro-bind", b.src, b.dest);

  // Protected files inside the writable folders, last. `.git` is bound onto
  // itself first: a mount point cannot be renamed away and replaced. (A
  // read-only project needs none of its own; a harness's still do.)
  const protect = (profile.harness?.protect ?? []).filter(exists);
  if (!profile.readOnlyProject) {
    const dotGit = path.join(profile.root, ".git");
    if (profile.protect.present.some((p) => p.startsWith(dotGit + path.sep))) args.push("--bind", dotGit, dotGit);
    protect.push(...profile.protect.present);
  }
  for (const p of protect.sort((a, b) => depth(a) - depth(b))) args.push("--ro-bind", p, p);

  // DNS through pasta: its address in place of the host's resolver (whose
  // 127.0.0.53 is not reachable from the jail's network).
  if (network === "pasta") {
    const target = realpathOr("/etc/resolv.conf");
    if (!target.startsWith("/etc/")) args.push("--dir", path.dirname(target));
    args.push("--ro-bind", resolvConf(), target);
  }

  args.push("--chdir", opts.cwd, "--", ...argv);

  const env: Record<string, string> = {};
  for (const key of ENV_KEEP) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  Object.assign(env, {
    HOME: home,
    USER: profile.user,
    LOGNAME: profile.user,
    PATH: jailPath(process.env.PATH ?? "", home, profile.user),
    TERM: opts.term ?? "dumb",
    TMPDIR: "/tmp",
    PAGER: "cat",
    GIT_PAGER: "cat",
    SBX_SANDBOXED: "1",
    SBX_SANDBOX_KIND: "jail",
    AGENT_SH_JAIL: "1",
    ...opts.env,
  });
  const nixConf = nixConfig(home, network !== "off");
  if (nixConf) env.NIX_CONFIG = nixConf;

  if (network === "pasta") {
    const guard = found.ip && found.sh ? [found.sh, "-c", GUARD_SCRIPT, "jail-net", found.ip, ...hostAddresses(), "--"] : [];
    return {
      file: found.pasta!,
      args: [
        "--config-net", "--quiet",
        // Nothing forwarded in or out, and the host's loopback stays the host's.
        "-t", "none", "-u", "none", "-T", "none", "-U", "none",
        "--map-host-loopback", "none",
        "--dns-forward", JAIL_DNS,
        "--", ...guard, found.bwrap, ...args,
      ],
      env,
      network,
      hostGuarded: guard.length > 0,
    };
  }
  return { file: found.bwrap, args, env, network, hostGuarded: false };
}

// ── After the run ──────────────────────────────────────────────────

/** git config keys that run a program (checked in a repository made in the jail). */
const GIT_RUNS = /^(core\.(hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)|include\..*|includeif\..*|filter\..*\.(clean|smudge|process)|diff\..*\.(textconv|command)|merge\..*\.driver|credential\..*|gpg\..*program|sequence\.editor|pager\..*|interactive\.difffilter|.*\.(cmd|command|helper|program|tool))$/;

/**
 * Restore the protected paths that were missing when the jail was built:
 * anything that appeared at one is moved to ~/.agent-sh/jail/quarantine.
 * A repository the agent created (no `.git` before) is kept, but a config
 * that runs programs and hooks that are not git's samples are moved.
 * Returns what was moved, relative to the project.
 */
export function restoreProtected(profile: JailProfile): string[] {
  const moved: string[] = [];
  let quarantine: string | null = null;
  const move = (p: string) => {
    quarantine ??= path.join(jailDir(), "quarantine", new Date().toISOString().replace(/[:.]/g, "-"));
    // The project's paths by their place in it, a harness's under ~.
    const inProject = within(p, profile.root);
    const rel = inProject ? path.relative(profile.root, p) : `~/${path.relative(profile.home, p)}`;
    const dest = inProject
      ? path.join(quarantine, path.basename(profile.root), rel)
      : path.join(quarantine, "home", path.relative(profile.home, p));
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(p, dest);
      moved.push(rel);
    } catch {
      try {
        fs.rmSync(p, { recursive: true, force: true });
        moved.push(rel);
      } catch { /* leave it: reported by the caller as not restored */ }
    }
  };
  for (const p of profile.harness?.absent ?? []) if (exists(p)) move(p);
  // A protected link that was changed: what is there now goes, the link comes back.
  for (const { path: p, target } of [...profile.protect.links, ...(profile.harness?.links ?? [])]) {
    if (linkTarget(p) === target) continue;
    if (exists(p)) move(p);
    else moved.push(within(p, profile.root) ? path.relative(profile.root, p) : `~/${path.relative(profile.home, p)}`);
    if (exists(p)) continue;
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.symlinkSync(target, p);
    } catch { /* the link is gone: reported among what moved */ }
  }
  for (const p of profile.protect.absent) {
    if (!exists(p)) continue;
    if (path.basename(p) !== ".git") {
      move(p);
      continue;
    }
    if (!fs.lstatSync(p).isDirectory()) {
      move(p);
      continue;
    }
    const config = path.join(p, "config");
    if (exists(config)) {
      const keys = spawnSync("git", ["config", "--file", config, "--list", "--name-only", "--no-includes"], {
        encoding: "utf8", timeout: 5_000, env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: "/nonexistent" },
      });
      const names = keys.status === 0 ? keys.stdout.split("\n").map((k) => k.trim().toLowerCase()).filter(Boolean) : ["unreadable"];
      if (names.some((k) => k === "unreadable" || GIT_RUNS.test(k))) move(config);
    }
    try {
      for (const hook of fs.readdirSync(path.join(p, "hooks"))) {
        if (!hook.endsWith(".sample")) move(path.join(p, "hooks", hook));
      }
    } catch { /* no hooks */ }
  }
  return moved;
}

/** One line for the agent and you about what restoreProtected moved. */
export function restoredNote(moved: string[]): string {
  return moved.length === 0
    ? ""
    : `[jail: ${moved.join(", ")} ${moved.length === 1 ? "is a protected path" : "are protected paths"} ` +
      `(they run code outside the jail), so ${moved.length === 1 ? "it was" : "they were"} moved to ` +
      `${path.join(jailDir(), "quarantine")}. Ask the user to make such changes.]`;
}

// ── What the agent is told ─────────────────────────────────────────

/**
 * The jail as the agent's instructions describe it: what it may change, the
 * network, nix, VMs, and what to do for anything else. `shell` names how it
 * runs commands ("Shell commands", "Bash"). `harness`: the agent itself runs
 * whole in the jail (claude-code, pi, …), not only its tools; `egress`: with
 * web off it still reaches its own API, through agent-sh's proxy.
 */
export function jailInstructionsText(
  profile: JailProfile,
  opts: { shell?: string; suggest?: string; harness?: string; egress?: boolean } = {},
): string {
  const shell = opts.shell ?? "Shell commands";
  const suggest = opts.suggest ?? "suggest_command";
  const whole = opts.harness !== undefined;
  const tools = getJailTools();
  const network: JailNetwork = !profile.web ? "off" : tools?.pasta ? "pasta" : "host";
  const nix = profile.nix && fs.existsSync("/nix/var/nix/daemon-socket/socket");
  const lines = [
    profile.readOnlyProject ? "# Read-only mode (a jail)" : "# Jailed mode",
    profile.readOnlyProject
      ? `You run in a jail with the project ${profile.root} read-only: you cannot change the user's files. ` +
        "Do not try to; your edit tools fail with \"read-only file system\"."
      : `You can change files only under ${profile.root} (the project). Writes anywhere else are refused or vanish.`,
  ];
  const readable = profile.readOnlyProject ? [...profile.rw, ...profile.ro] : profile.ro;
  if (!profile.readOnlyProject && profile.rw.length > 0) lines.push(`Also writable: ${profile.rw.join(", ")}.`);
  if (readable.length > 0) lines.push(`Also readable: ${readable.join(", ")}.`);
  lines.push(
    whole
      ? `You run whole in a sandbox built from nothing, with every command and tool: the system (/nix, /etc, /usr) is ` +
        "read-only, your home holds only your own settings and sessions, /tmp is private (it lasts until you are " +
        "restarted), and the user's other files, keys and services are not there."
      : `${shell} and your tools run in a sandbox built from nothing: the system (/nix, /etc, /usr) is read-only, ` +
        "your home starts empty and /tmp is private (what you put there lasts only for this session), " +
        "and the user's files, sessions, keys and services are not there." +
        (opts.shell ? "" : " A program left running in the background is stopped when its command ends."),
  );
  if (!profile.readOnlyProject) {
    lines.push(
      "Protected, read-only even in the project: .git/config, .git/hooks and agent settings that run code " +
        "(.claude/settings*.json, .mcp.json, opencode.json, .opencode, .pi, .vibe)" +
        (whole ? ", and your own settings, hooks, plugins and skills" : "") + ". " +
        "So `git config`, `git remote add` and `git push -u` fail; commits work.",
    );
  }
  lines.push(
    network === "off"
      ? (whole && opts.egress
        ? "There is no network except your own API (through a proxy that refuses every other host). "
        : "There is no network: only loopback. ") +
        "Do not try to download anything" + (nix ? " except through nix." : ".")
      : network === "pasta"
        ? "The network works (the internet only: nothing on the user's machine is reachable)."
        : "The network works.",
  );
  if (nix) {
    lines.push(
      "A program you need is not installed? Use it through nix without installing anything: " +
        "`nix run nixpkgs#<package> -- <args>`, or `nix shell nixpkgs#<package> -c <command>`. " +
        "`nix build` works too. nix builds in the user's daemon and store" +
        (network === "off" ? ", which downloads packages for you even without network." : "."),
    );
    if (network === "off") {
      lines.push(
        "Flake inputs are another matter: nix fetches those itself, so without network only inputs already in the " +
          "store work (a flake.lock from a run with network). For nixpkgs add `--override-input nixpkgs nixpkgs`: " +
          "that is the system's own nixpkgs, in the store.",
      );
    } else {
      lines.push(
        "To build flakes later without network, lock them now: `nix flake lock --override-input nixpkgs nixpkgs` " +
          "pins nixpkgs to the system's own, and the other inputs are fetched into the store.",
      );
    }
  }
  if (nix && profile.kvm && fs.existsSync("/dev/kvm")) {
    lines.push(
      "You can test in VMs (/dev/kvm is here; a guest's network is the jail's: " +
        (network === "off" ? "none" : "the internet") + "):\n" +
        "- A NixOS test: `nix build .#checks.<system>.<name> -L` (it runs in the daemon's build sandbox).\n" +
        "- A whole system: `nixos-rebuild build-vm --flake .#<host>`, then `NIX_DISK_IMAGE=/tmp/<host>.qcow2 ./result/bin/run-<host>-vm` " +
        "(the disk image stays out of the project). With `virtualisation.vmVariant.virtualisation.graphics = false` it uses the " +
        "terminal as its console; wrap it in `timeout` and power the guest off from inside (a systemd service that runs " +
        "`systemctl poweroff` after printing what you need to /dev/ttyS0).\n" +
        "- microvm.nix: `nix run .#nixosConfigurations.<name>.config.microvm.declaredRunner`, with " +
        "`microvm.interfaces = [ { type = \"user\"; … } ]` (tap and bridge networks need root, which the jail does not have).",
    );
  }
  lines.push(
    `Nothing outside can be switched from here (sudo cannot work in the jail): for \`sudo nixos-rebuild switch\` ` +
      "or any change outside the project, explain it and " +
      (suggest ? `call ${suggest} so the user can run it.` : "give the user the command to run."),
  );
  if (!whole) lines.push("Delegating to other agents and typing into the user's shell are unavailable.");
  return lines.join("\n");
}
