import test from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../../src/core/event-bus.js";
import { followUpQuery, watchFollowUps } from "../../src/shell/follow-up.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

function setup(interactive: Record<string, boolean> = { agent: true }) {
  const bus = new EventBus();
  const runs: { id: string; query: string }[] = [];
  bus.on("input-mode:run", (e) => runs.push(e));
  const followUps = watchFollowUps(bus, (id) => interactive[id] ?? false);
  const finish = (command: string, exitCode: number | null = 0) => {
    bus.emit("shell:command-done", { command, output: "", outputRaw: "", cwd: "/", exitCode });
    bus.emit("shell:prompt-ready", {});
  };
  return { bus, runs, followUps, finish };
}

test("a !command from an interactive mode brings the agent back once the prompt is drawn", async () => {
  const { bus, runs, finish } = setup();
  bus.emit("input-mode:shell-command", { id: "agent", command: "make test" });
  bus.emit("shell:command-done", { command: "make test", output: "", outputRaw: "", cwd: "/", exitCode: 2 });
  assert.deepEqual(runs, [], "not before the prompt is ready");
  bus.emit("shell:prompt-ready", {});
  await settle();
  assert.deepEqual(runs, [{ id: "agent", query: followUpQuery("make test", 2) }]);
  assert.match(runs[0]!.query, /`make test` \(exit 2\)/);

  finish("ls");                                       // nothing watched any more
  await settle();
  assert.equal(runs.length, 1);
});

test("a command the agent staged during a turn of the mode is watched; outside a turn it is not", async () => {
  const { bus, runs, followUps, finish } = setup();
  followUps.turn("agent");
  bus.emit("shell:queue-command", { command: "git status" });
  bus.emit("agent:processing-done", {} as never);
  finish("git status", null);
  await settle();
  assert.deepEqual(runs, [{ id: "agent", query: "I ran `git status`. Explain the result and suggest the next command." }]);

  bus.emit("shell:queue-command", { command: "rm -rf build" });   // no agent-mode turn running
  finish("rm -rf build");
  await settle();
  assert.equal(runs.length, 1);
});

test("the next command to finish is the one: named as typed for !command, as run for a staged one", async () => {
  const { bus, runs, followUps, finish } = setup();
  bus.emit("input-mode:shell-command", { id: "agent", command: "ls /x" });
  finish("ls --color=tty /x", 2);                     // bash reports aliases expanded
  finish("pwd");                                      // the watch is used up
  await settle();
  assert.deepEqual(runs.map((r) => r.query), [followUpQuery("ls /x", 2)]);

  followUps.turn("agent");
  bus.emit("shell:queue-command", { command: "git log" });
  finish("git log -3");                               // you edited it before Enter
  await settle();
  assert.equal(runs[1]!.query, followUpQuery("git log -3", 0));
});

test("direct modes never come back", async () => {
  const { bus, runs, finish } = setup({ agent: true, quiet: false });
  bus.emit("input-mode:shell-command", { id: "quiet", command: "ls" });
  finish("ls");
  await settle();
  assert.deepEqual(runs, []);
});
