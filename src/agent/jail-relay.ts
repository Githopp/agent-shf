/**
 * The jail relay: runs inside a jail in front of a harness (see
 * jail-harness.ts), opens what the harness needs across the jail's walls,
 * then runs it.
 *
 *   --egress <socket>          web off: a proxy port on the jail's loopback that
 *                              leads to agent-sh's proxy (a unix socket outside),
 *                              which lets only the harness's API hosts through;
 *                              the harness gets HTTPS_PROXY for it.
 *   --ingress <socket>=<port>  a unix socket agent-sh connects to, leading to
 *                              <port> on the jail's loopback (`opencode serve`).
 *   -- <command> <args…>       the harness: stdio inherited, its exit is ours.
 */
import { spawn } from "node:child_process";
import * as net from "node:net";
import * as os from "node:os";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const flags = sep >= 0 ? argv.slice(0, sep) : argv;
const command = sep >= 0 ? argv.slice(sep + 1) : [];

let egress: string | undefined;
const ingress: Array<{ socket: string; port: number }> = [];
for (let i = 0; i < flags.length; i++) {
  if (flags[i] === "--egress") egress = flags[++i];
  else if (flags[i] === "--ingress") {
    const [socket, port] = (flags[++i] ?? "").split("=");
    if (socket && port) ingress.push({ socket, port: Number(port) });
  }
}

function join(a: net.Socket, b: net.Socket): void {
  a.on("error", () => b.destroy());
  b.on("error", () => a.destroy());
  a.on("close", () => b.destroy());
  b.on("close", () => a.destroy());
  a.pipe(b);
  b.pipe(a);
}

/** Connect to agent-sh's proxy; it may still be starting (a few retries). */
function connectEgress(socket: string, done: (upstream: net.Socket | null) => void, left = 20): void {
  const upstream = net.connect(socket);
  upstream.once("connect", () => {
    upstream.removeAllListeners("error");
    done(upstream);
  });
  upstream.once("error", (err: NodeJS.ErrnoException) => {
    if (left > 0 && (err.code === "ENOENT" || err.code === "ECONNREFUSED")) {
      setTimeout(() => connectEgress(socket, done, left - 1), 100);
    } else {
      done(null);
    }
  });
}

async function main(): Promise<void> {
  if (command.length === 0) {
    process.stderr.write("jail relay: nothing to run\n");
    process.exit(2);
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (egress) {
    const to = egress;
    const server = net.createServer((client) => {
      client.pause();
      client.on("error", () => {});
      connectEgress(to, (upstream) => {
        if (!upstream) {
          client.destroy();
          return;
        }
        join(client, upstream);
        client.resume();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    server.unref();
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    Object.assign(env, {
      HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url,
      NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1",
      // node's own fetch reads the proxy variables only when asked to.
      NODE_USE_ENV_PROXY: "1",
    });
  }
  for (const { socket, port } of ingress) {
    const server = net.createServer((client) => join(client, net.connect(port, "127.0.0.1")));
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    server.unref();
  }
  const child = spawn(command[0]!, command.slice(1), { stdio: "inherit", env });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (err) => {
    process.stderr.write(`jail: cannot start ${command[0]}: ${err.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    process.exit(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
  });
}

void main();
