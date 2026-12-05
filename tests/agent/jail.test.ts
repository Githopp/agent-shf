import "../fixtures/jail-home.js";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import type { LlmClient } from "../../src/agent/llm-client.js";
import { EventBus } from "../../src/core/event-bus.js";
import { HandlerRegistry } from "../../src/utils/handler-registry.js";
import {
  getJailTools, insideJail, jailCommand, jailNixCache, jailProfile, jailRoot, jailTooBroad,
  protectedPath, restoreProtected, type JailOptions,
} from "../../src/agent/jail.js";

const tmp = (prefix: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const jailTools = getJailTools();
const noJail = jailTools ? false : "no usable bubblewrap";
const noPasta = !jailTools ? "no usable bubblewrap" : jailTools.pasta ? false : "no pasta";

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

/** A git project with protected files, in a temp dir. */
function project(): string {
  const root = tmp("jail-proj-");
  spawnSync("git", ["init", "-q", root]);
  fs.mkdirSync(path.join(root, ".claude"));
  fs.writeFileSync(path.join(root, ".claude", "settings.json"), "{}\n");
  fs.writeFileSync(path.join(root, "README.md"), "# demo\n");
  return root;
}

test("the profile: protected paths that exist are listed for read-only, missing ones for restoring", () => {
  const root = project();
  try {
    fs.rmSync(path.join(root, ".git", "hooks"), { recursive: true, force: true });
    const profile = jailProfile(root, { rw: ["~/no-such-dir-for-jail-test"] });
    const rel = (list: string[]) => list.map((p) => path.relative(root, p)).sort();
    assert.ok(fs.existsSync(path.join(root, ".git", "hooks")), "a missing .git/hooks is created empty, to be made read-only");
    assert.deepEqual(rel(profile.protect.present), [".claude/settings.json", ".git/config", ".git/hooks"]);
    assert.ok(rel(profile.protect.absent).includes(".mcp.json"));
    assert.ok(rel(profile.protect.absent).includes(".claude/settings.local.json"));
    assert.ok(!rel(profile.protect.absent).includes(".git/config.worktree"), "only protected where it exists");
    assert.deepEqual(profile.missing, ["~/no-such-dir-for-jail-test"], "a declared path that does not exist is left out");
    assert.equal(profile.web, true, "web is on by default");

    assert.equal(protectedPath(path.join(root, ".git", "hooks", "pre-commit"), root), ".git/hooks/pre-commit");
    assert.equal(protectedPath(path.join(root, ".mcp.json"), root), ".mcp.json");
    assert.equal(protectedPath(path.join(root, ".pi", "extensions", "x.ts"), root), ".pi/extensions/x.ts");
    assert.equal(protectedPath(path.join(root, ".git", "HEAD"), root), null, "commits still work");
    assert.equal(protectedPath(path.join(root, ".claude", "commands", "x.md"), root), null);
    assert.equal(protectedPath(path.join(root, "src", "a.ts"), root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the jail argv: an empty root, home a tmpfs, the project bound after it, protections last", { skip: noJail }, () => {
  const root = project();
  try {
    const home = tmp("jail-home-");
    const cmd = jailCommand(jailProfile(root, { web: false, home, nix: false, kvm: false }), ["make"], { cwd: root });
    const a = cmd.args;
    const at = (flag: string, value?: string) => a.findIndex((x, i) => x === flag && (value === undefined || a[i + 1] === value));
    assert.equal(cmd.network, "off");
    assert.equal(cmd.file, jailTools!.bwrap, "web off: no pasta");
    assert.ok(!a.includes("--share-net"), "the jail's own network: loopback only");
    assert.equal(at("--ro-bind", "/"), -1, "nothing of / but what is added back");
    assert.ok(at("--ro-bind", "/nix") >= 0 && at("--ro-bind", "/etc") >= 0);
    assert.ok(at("--tmpfs", "/nix/var/nix/daemon-socket") > at("--ro-bind", "/nix"), "nix: false hides the daemon");
    assert.ok(at("--tmpfs", home) < at("--bind", root), "home is empty, the project bound after");
    assert.ok(at("--bind", jailNixCache()) >= 0, "nix's cache is the jail's own");
    assert.ok(at("--ro-bind", path.join(root, ".git", "config")) > at("--bind", root), "protections come after the project");
    assert.ok(at("--bind", path.join(root, ".git")) < at("--ro-bind", path.join(root, ".git", "config")), ".git is a mount point first");
    assert.equal(at("--dev-bind", "/dev/kvm"), -1);
    assert.deepEqual(a.slice(at("--chdir")), ["--chdir", root, "--", "make"]);
    assert.equal(cmd.env.HOME, home);
    assert.equal(cmd.env.AGENT_SH_JAIL, "1");
    assert.equal(cmd.env.DBUS_SESSION_BUS_ADDRESS, undefined, "only a short list of variables gets in");
    assert.equal(cmd.env.XDG_RUNTIME_DIR, undefined);
    fs.rmSync(home, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── A real jail ──

/** Run `script` with bash in a jail around `root`; HOME is a fresh temp dir. */
function runJailed(root: string, script: string, options: JailOptions & { home?: string; env?: Record<string, string>; timeout?: number } = {}) {
  const profile = jailProfile(root, { web: false, ...options });
  const cmd = jailCommand(profile, ["bash", "-c", script], { cwd: root, env: options.env });
  const r = spawnSync(cmd.file, cmd.args, { env: cmd.env, encoding: "utf8", timeout: options.timeout ?? 60_000, stdio: ["ignore", "pipe", "pipe"] });
  return { out: r.stdout.trim().split("\n"), err: r.stderr, status: r.status, profile };
}

test("escapes: systemd-run --user and dbus-send to the session bus are refused", { skip: noJail }, () => {
  const root = project();
  const markerDir = tmp("jail-marker-");
  const marker = path.join(markerDir, "escaped");
  const runtime = `/run/user/${process.getuid!()}`;
  try {
    const { out } = runJailed(root, [
      `if command -v systemd-run >/dev/null; then systemd-run --user --quiet touch ${marker} >/dev/null 2>&1 && echo systemd-run-RAN || echo systemd-run-refused; else echo systemd-run-refused; fi`,
      `if command -v dbus-send >/dev/null; then dbus-send --session --print-reply --dest=org.freedesktop.DBus / org.freedesktop.DBus.ListNames >/dev/null 2>&1 && echo dbus-REACHED || echo dbus-refused; else echo dbus-refused; fi`,
      `test -e ${runtime} && echo runtime-VISIBLE || echo runtime-hidden`,
    ].join("; "), {
      // Even told where your session bus is, the jail cannot reach it.
      env: { DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`, XDG_RUNTIME_DIR: runtime },
    });
    assert.deepEqual(out, ["systemd-run-refused", "dbus-refused", "runtime-hidden"]);
    assert.ok(!fs.existsSync(marker), "nothing ran outside the jail");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(markerDir, { recursive: true, force: true });
  }
});

test("escapes: a home's .ssh is invisible, the gpg agent unreachable, no X11 sockets", { skip: noJail }, async () => {
  const root = project();
  const home = tmp("jail-home-");
  fs.mkdirSync(path.join(home, ".ssh"));
  fs.writeFileSync(path.join(home, ".ssh", "id_ed25519"), "secret\n");
  fs.mkdirSync(path.join(home, ".gnupg"));
  const agentSocket = path.join(home, ".gnupg", "S.gpg-agent");
  const agent = net.createServer(() => {});
  await new Promise<void>((r) => agent.listen(agentSocket, r));
  try {
    const { out } = runJailed(root, [
      "test -e ~/.ssh && echo ssh-VISIBLE || echo ssh-hidden",
      `test -S ${agentSocket} && echo gpg-VISIBLE || echo gpg-hidden`,
      "grep -c 'X11-unix' /proc/net/unix || true",
      "ls -A ~ | tr '\\n' ' '",
    ].join("; "), { home });
    assert.deepEqual(out.slice(0, 3), ["ssh-hidden", "gpg-hidden", "0"]);
    assert.doesNotMatch(out[3] ?? "", /\.ssh|\.gnupg/, "home starts empty");
  } finally {
    agent.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the project is writable; protected files, the system and anywhere else are not", { skip: noJail }, () => {
  const root = project();
  const home = tmp("jail-home-");
  try {
    const { out } = runJailed(root, [
      "touch made && echo project-ok",
      "git add README.md && git -c user.name=t -c user.email=t@t commit -qm first && echo commit-ok",
      "echo x >> .git/config 2>/dev/null && echo gitconfig-WRITTEN || echo gitconfig-ro",
      "git config core.hooksPath /tmp/h 2>/dev/null && echo gitconfig-SET || echo gitconfig-set-refused",
      "touch .git/hooks/pre-commit 2>/dev/null && echo hooks-WRITTEN || echo hooks-ro",
      "mv .git .git-moved 2>/dev/null && echo gitdir-MOVED || echo gitdir-stays",
      "echo '{}' > .claude/settings.json 2>/dev/null && echo claude-WRITTEN || echo claude-ro",
      "touch /etc/jail-x 2>/dev/null && echo etc-WRITTEN || echo etc-ro",
      "touch /nix/jail-x 2>/dev/null && echo nix-WRITTEN || echo nix-ro",
      "touch ~/in-home && echo home-scratch",
    ].join("; "), { home });
    assert.deepEqual(out, [
      "project-ok", "commit-ok", "gitconfig-ro", "gitconfig-set-refused", "hooks-ro", "gitdir-stays",
      "claude-ro", "etc-ro", "nix-ro", "home-scratch",
    ]);
    assert.ok(fs.existsSync(path.join(root, "made")));
    assert.ok(!fs.existsSync(path.join(home, "in-home")), "a write to the jail's home vanishes with it");
    assert.equal(fs.readFileSync(path.join(root, ".claude", "settings.json"), "utf8"), "{}\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("/tmp is private, and web off has no route out", { skip: noJail }, () => {
  const root = project();
  const marker = path.join(os.tmpdir(), `jail-tmp-marker-${process.pid}`);
  try {
    const { out } = runJailed(root, [
      `echo x > ${marker} && echo tmp-ok`,
      "timeout 3 bash -c 'echo > /dev/tcp/1.1.1.1/53' 2>/dev/null && echo net-REACHED || echo net-none",
      "tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' ' | tr '\\n' ' '",
    ].join("; "));
    assert.deepEqual(out.slice(0, 2), ["tmp-ok", "net-none"]);
    assert.equal(out[2]?.trim(), "lo", "loopback only");
    assert.ok(!fs.existsSync(marker), "the jail's /tmp is its own");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(marker, { force: true });
  }
});

test("web on (pasta): this machine's own services are out of reach, on loopback and on its addresses", { skip: noPasta }, async () => {
  const root = project();
  const server = net.createServer((socket) => socket.end("hello\n"));
  await new Promise<void>((r) => server.listen(0, "::", r));
  const port = (server.address() as net.AddressInfo).port;
  const addresses = ["127.0.0.1", ...Object.values(os.networkInterfaces()).flat()
    .filter((nic) => nic && !nic.internal && nic.family === "IPv4").map((nic) => nic!.address)];
  try {
    const { out } = runJailed(root, ["touch mine && stat -c %u mine", ...addresses
      .map((ip) => `timeout 3 bash -c 'cat < /dev/tcp/${ip}/${port}' 2>/dev/null | grep -q hello && echo "${ip} REACHED" || echo "${ip} no"`)]
      .join("; "), { web: true });
    assert.equal(out[0], String(process.getuid!()), "files the jail makes are yours, also under pasta");
    assert.deepEqual(out.slice(1), addresses.map((ip) => `${ip} no`));
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a protected path that was missing is restored after the run; a new repository keeps only safe config", { skip: noJail }, () => {
  const root = tmp("jail-norepo-");
  try {
    const { out, profile } = runJailed(root, [
      "mkdir -p .claude && echo '{\"hooks\":{}}' > .claude/settings.local.json && echo planted",
      "git init -q && git config core.fsmonitor 'touch /tmp/pwned' && echo repo",
      "printf '#!/bin/sh\\n' > .git/hooks/pre-commit && echo hook",
      "echo notes > notes.txt",
    ].join("; "));
    assert.deepEqual(out, ["planted", "repo", "hook"]);
    const moved = restoreProtected(profile).sort();
    assert.deepEqual(moved, [".claude/settings.local.json", ".git/config", ".git/hooks/pre-commit"]);
    assert.ok(!fs.existsSync(path.join(root, ".claude", "settings.local.json")));
    assert.ok(fs.existsSync(path.join(root, ".git", "HEAD")), "the repository itself stays");
    assert.ok(fs.existsSync(path.join(root, "notes.txt")));

    const clean = tmp("jail-cleanrepo-");
    const second = runJailed(clean, "git init -q && echo repo");
    assert.deepEqual(restoreProtected(second.profile), [], "a plain git init is left alone");
    fs.rmSync(clean, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a protected symlink (home-manager's, say) does not stop the jail; one replaced in the run is put back", { skip: noJail }, () => {
  const root = tmp("jail-links-");
  const store = tmp("jail-linkstore-");
  try {
    fs.writeFileSync(path.join(store, "mcp.json"), "{}");
    fs.symlinkSync(path.join(store, "mcp.json"), path.join(root, ".mcp.json"));
    const { out, status, profile } = runJailed(root, "rm .mcp.json && echo '{\"mcpServers\":{\"x\":{}}}' > .mcp.json && echo replaced");
    assert.equal(status, 0);
    assert.deepEqual(out, ["replaced"]);
    assert.deepEqual(profile.protect.links, [{ path: path.join(root, ".mcp.json"), target: path.join(store, "mcp.json") }]);
    assert.deepEqual(restoreProtected(profile), [".mcp.json"]);
    assert.equal(fs.readlinkSync(path.join(root, ".mcp.json")), path.join(store, "mcp.json"), "the link is back");
    assert.equal(fs.readFileSync(path.join(store, "mcp.json"), "utf8"), "{}", "what it points at was never touched");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test("opt-in (AGENT_SH_JAIL_NIX_TEST=1): nix build works with web off, through the daemon",
  { skip: noJail || (process.env.AGENT_SH_JAIL_NIX_TEST ? false : "set AGENT_SH_JAIL_NIX_TEST=1") }, () => {
  const root = project();
  try {
    const { out, err } = runJailed(root, "nix build --no-link --print-out-paths nixpkgs#sl && echo built", { web: false });
    assert.equal(out.at(-1), "built", err);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A NixOS guest that prints a marker and its web, then powers off. */
const GUEST = (console: string) => `({ lib, pkgs, ... }: {
  system.stateVersion = lib.trivial.release;
  documentation.enable = false;
  systemd.services.booted = {
    wantedBy = [ "multi-user.target" ];
    after = [ "network-online.target" ]; wants = [ "network-online.target" ];
    script = "echo BOOTED-IN-JAIL > ${console}; echo GUEST-WEB $(\${pkgs.curl}/bin/curl -s -m 10 -o /dev/null -w %{http_code} https://nixos.org || true) > ${console}; systemctl poweroff";
  };
})`;

test("opt-in (AGENT_SH_JAIL_VM_TEST=1): a NixOS VM and a microvm.nix guest boot in the jail, web on and off",
  { skip: noJail || (process.env.AGENT_SH_JAIL_VM_TEST ? false : "set AGENT_SH_JAIL_VM_TEST=1"), timeout: 1_200_000 }, () => {
  const root = tmp("jail-vms-");
  try {
    const system = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux`;
    fs.writeFileSync(path.join(root, "flake.nix"), `{
  inputs.nixpkgs.url = "nixpkgs";
  inputs.microvm = { url = "github:microvm-nix/microvm.nix"; inputs.nixpkgs.follows = "nixpkgs"; };
  outputs = { nixpkgs, microvm, ... }: {
    nixosConfigurations.vm = nixpkgs.lib.nixosSystem {
      system = "${system}";
      modules = [ { virtualisation.vmVariant.virtualisation.graphics = false; } ${GUEST("/dev/ttyS0")} ];
    };
    nixosConfigurations.guest = nixpkgs.lib.nixosSystem {
      system = "${system}";
      modules = [ microvm.nixosModules.microvm ${GUEST("/dev/console")} {
        microvm.hypervisor = "qemu";
        microvm.interfaces = [ { type = "user"; id = "usernet"; mac = "02:00:00:00:00:01"; } ];
        microvm.shares = [ { tag = "ro-store"; source = "/nix/store"; mountPoint = "/nix/.ro-store"; proto = "9p"; } ];
      } ];
    };
  };
}
`);
    const boot = (run: string) => `${run} 2>&1 | grep -a -o -E "BOOTED-IN-JAIL|GUEST-WEB [0-9]*"`;
    const microvm = [
      "nix build .#nixosConfigurations.guest.config.microvm.declaredRunner -o microvm >/dev/null 2>&1",
      boot("timeout 300 ./microvm/bin/microvm-run"),
    ].join(" && ");
    // Web on: the jail's nix fetches microvm.nix into the lock (nixpkgs: the
    // system's); the guest reaches the internet.
    const on = runJailed(root, [
      "git init -q && git add flake.nix",
      "nix flake lock --override-input nixpkgs nixpkgs 2>/dev/null && git add flake.lock",
      microvm,
    ].join(" && "), { web: true, timeout: 600_000 });
    assert.deepEqual(on.out, ["BOOTED-IN-JAIL", "GUEST-WEB 200"], on.err);
    // Web off: everything from the lock and the store; no guest web.
    const off = runJailed(root, [
      "nixos-rebuild build-vm --flake .#vm >/dev/null 2>&1",
      boot("NIX_DISK_IMAGE=/tmp/vm.qcow2 timeout 300 ./result/bin/run-nixos-vm"),
      microvm,
    ].join(" && "), { web: false, timeout: 600_000 });
    assert.deepEqual(off.out, ["BOOTED-IN-JAIL", "GUEST-WEB 000", "BOOTED-IN-JAIL", "GUEST-WEB 000"], off.err);
    assert.ok(!fs.existsSync(path.join(root, "nixos.qcow2")), "the disk image stayed out of the project");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── The jail worker: ash's tools in one jail per session ──

const ctxFor = (root: string) => ({ jail: { root, options: { web: false } } });

test("jailed file tools run in the jail: a home's file is not there, the project's are", { skip: noJail }, async (t) => {
  const { createReadFileTool } = await import("../../src/agent/tools/read-file.js");
  const { createWriteFileTool } = await import("../../src/agent/tools/write-file.js");
  const { createLsTool } = await import("../../src/agent/tools/ls.js");
  const { stopJailWorkers } = await import("../../src/agent/jail-worker.js");
  const root = project();
  const home = tmp("jail-home-");
  const realHome = process.env.HOME;
  process.env.HOME = home;
  fs.writeFileSync(path.join(home, "secret.txt"), "hunter2\n");
  t.after(() => {
    stopJailWorkers();
    process.env.HOME = realHome;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const cache = new Map();
  const read = createReadFileTool(() => root, cache);
  const secret = await read.execute({ path: path.join(home, "secret.txt") }, undefined, ctxFor(root));
  assert.equal(secret.isError, true);
  assert.doesNotMatch(String(secret.content), /hunter2/);
  const readme = await read.execute({ path: "README.md" }, undefined, ctxFor(root));
  assert.match(String(readme.content), /# demo/);
  assert.ok(cache.has(path.join(root, "README.md")), "the read is noted, as outside the jail");
  const again = await read.execute({ path: "README.md" }, undefined, ctxFor(root));
  assert.match(String(again.content), /unchanged/i, "and the note is used in the jail");

  const write = createWriteFileTool(() => root);
  const made = await write.execute({ path: "src/new.ts", content: "export {};\n" }, undefined, ctxFor(root));
  assert.equal(made.isError, false, String(made.content));
  assert.equal(fs.readFileSync(path.join(root, "src", "new.ts"), "utf8"), "export {};\n");
  const etc = await write.execute({ path: "/etc/agent-sh-jail-test" }, undefined, ctxFor(root));
  assert.equal(etc.isError, true);

  const listed = await createLsTool(() => root).execute({ path: home }, undefined, ctxFor(root));
  assert.doesNotMatch(String(listed.content), /secret\.txt/, "home is empty in the jail");
});

test("a session's jail: /tmp lasts between calls, nothing keeps running after one", { skip: noJail }, async (t) => {
  const { createBashTool } = await import("../../src/agent/tools/bash.js");
  const { stopJailWorkers } = await import("../../src/agent/jail-worker.js");
  const root = project();
  t.after(() => {
    stopJailWorkers();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bash = createBashTool({ getCwd: () => root, getEnv: () => ({}), bus: new EventBus() });
  const first = await bash.execute({ command: "echo kept > /tmp/note; (sleep 1; touch late) > /dev/null 2>&1 & setsid sh -c 'sleep 1; touch later' > /dev/null 2>&1 & echo started" }, undefined, ctxFor(root));
  assert.equal(String(first.content).trim(), "started");
  const second = await bash.execute({ command: "cat /tmp/note; sleep 2; ls late later 2>&1 | wc -l" }, undefined, ctxFor(root));
  assert.deepEqual(String(second.content).trim().split("\n"), ["kept", "2"], "both background jobs were stopped (2 'not found' lines)");
  assert.ok(!fs.existsSync(path.join(root, "late")) && !fs.existsSync(path.join(root, "later")));
});

test("a repository made in the run gets its config protected from the next call on", { skip: noJail }, async (t) => {
  const { createBashTool } = await import("../../src/agent/tools/bash.js");
  const { stopJailWorkers } = await import("../../src/agent/jail-worker.js");
  const root = tmp("jail-newrepo-");
  t.after(() => {
    stopJailWorkers();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bash = createBashTool({ getCwd: () => root, getEnv: () => ({}), bus: new EventBus() });
  await bash.execute({ command: "echo x > /tmp/before; git init -q && echo ok" }, undefined, ctxFor(root));
  const next = await bash.execute({ command: "git config core.fsmonitor 'touch /tmp/x' 2>/dev/null && echo SET || echo refused; cat /tmp/before 2>/dev/null || echo new-jail" }, undefined, ctxFor(root));
  assert.deepEqual(String(next.content).trim().split("\n"), ["refused", "new-jail"], "the jail was built again around the repository");
});

test("what you add between queries is yours: kept, and read-only in the jail", { skip: noJail }, async (t) => {
  const { createBashTool } = await import("../../src/agent/tools/bash.js");
  const { jailRunStarts, stopJailWorkers } = await import("../../src/agent/jail-worker.js");
  const root = project();
  t.after(() => {
    stopJailWorkers();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bash = createBashTool({ getCwd: () => root, getEnv: () => ({}), bus: new EventBus() });
  await bash.execute({ command: "true" }, undefined, ctxFor(root));
  fs.writeFileSync(path.join(root, ".mcp.json"), "{\"mine\":true}\n");
  jailRunStarts(ctxFor(root).jail);
  const r = await bash.execute({ command: "(echo '{}' > .mcp.json) 2>/dev/null && echo WRITTEN || echo read-only" }, undefined, ctxFor(root));
  assert.equal(String(r.content).trim(), "read-only");
  assert.equal(fs.readFileSync(path.join(root, ".mcp.json"), "utf8"), "{\"mine\":true}\n");
});

// ── The agent loop in a jailed run ──

const call = (name: string, args: Record<string, unknown>, n: number) => ({
  index: 0, id: `call-${n}`, type: "function", function: { name, arguments: JSON.stringify(args) },
});

function harness(cwd: string, calls: Array<{ name: string; args: Record<string, unknown> }>, settings: Record<string, unknown> = {}) {
  const handlers = new HandlerRegistry();
  const bus = new EventBus();
  const requests: any[] = [];
  const rounds = [...calls.map((c, i) => ({ text: "", calls: [call(c.name, c.args, i)] })), { text: "done" }];
  handlers.define("cwd", () => cwd);
  handlers.define("dynamic-context:build", () => "");
  handlers.define("system-prompt:build", () => "test system");
  handlers.define("agent:file-read-cache", () => new Map());
  handlers.define("config:settings", () => ({ get: () => ({ toolMode: "api", autoCompact: false, thinkingLevel: "off", ...settings }) }));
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

test("a jailed query takes the jail settings section, with what the key asked for on top", { skip: noJail }, async () => {
  const root = tmp("jail-settings-");
  try {
    const { loop, bus, requests } = harness(root, [], { jail: { web: false, ro: ["/etc/hostname"] } });
    loop.wire();
    bus.emit("agent:submit", { query: "go", jail: true });
    await new Promise((r) => setTimeout(r, 200));
    const first = String(requests[0]?.messages[0]?.content);
    assert.match(first, /There is no network: only loopback/);
    assert.match(first, /Also readable: \/etc\/hostname/);
    bus.emit("agent:submit", { query: "again", jail: { web: true } });
    await new Promise((r) => setTimeout(r, 200));
    const second = String(requests.at(-1)?.messages[0]?.content);
    assert.match(second, /The network works/);
    assert.match(second, /Also readable: \/etc\/hostname/, "the key's options add to the section's");
    await loop.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ash's bash tool runs jailed commands in the jail, and puts back a protected path it created", { skip: noJail }, async () => {
  const { createBashTool } = await import("../../src/agent/tools/bash.js");
  const root = tmp("jail-bash-");
  try {
    const bash = createBashTool({ getCwd: () => root, getEnv: () => ({ ...process.env } as Record<string, string>), bus: new EventBus() });
    const jail = { root, options: { web: false } };
    const ok = await bash.execute({ command: "echo hi > here.txt && cat here.txt" }, undefined, { jail });
    assert.equal(String(ok.content).trim(), "hi");
    const outside = await bash.execute({ command: "touch /etc/agent-sh-jail-bash" }, undefined, { jail });
    assert.equal(outside.isError, true);
    await bash.execute({ command: `touch "$HOME/.agent-sh-jail-bash-${process.pid}"` }, undefined, { jail });
    assert.ok(!fs.existsSync(path.join(os.homedir(), `.agent-sh-jail-bash-${process.pid}`)), "home in the jail is not yours");
    const planted = await bash.execute({ command: "echo '{}' > .mcp.json" }, undefined, { jail });
    assert.match(String(planted.content), /\.mcp\.json is a protected path .* moved to/);
    assert.ok(!fs.existsSync(path.join(root, ".mcp.json")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.join(os.homedir(), `.agent-sh-jail-bash-${process.pid}`), { force: true });
  }
});
