/**
 * `renderToolArgs`: the exact arguments of a tool call, drawn under its call
 * line in `full` output mode — pretty-printed, indented, wrapped, never cut.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { renderToolArgs } = await import("../../src/utils/tool-display.js");

/** The lines with their SGR colours taken off. */
function plain(lines: string[]): string[] {
  return lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
}

/** The arguments without colour or the two columns they are indented by. */
function args(lines: string[]): string {
  return plain(lines).map((line) => line.replace(/^  /, "")).join("\n");
}

test("a lone one-line command reads as $ <command> rather than as JSON", () => {
  assert.deepEqual(args(renderToolArgs({ command: "ls -la" }, 80)), "$ ls -la");
});

test("the arguments are dim and indented under the call line", () => {
  const lines = renderToolArgs({ path: "a.ts" }, 80);
  for (const line of lines) {
    assert.ok(line.startsWith("  \x1b[2m"), `indented and dim: ${JSON.stringify(line)}`);
    assert.ok(line.endsWith("\x1b[0m"), "and reset");
  }
});

test("a call with several arguments is pretty-printed JSON, two spaces per level", () => {
  assert.equal(
    args(renderToolArgs({ path: "a.ts", pattern: "x" }, 80)),
    ["{", '  "path": "a.ts",', '  "pattern": "x"', "}"].join("\n"),
  );
});

test("nested objects and arrays keep their indentation", () => {
  assert.equal(
    args(renderToolArgs({ opts: { deep: [1, { k: true }] }, none: null }, 80)),
    [
      "{",
      '  "opts": {',
      '    "deep": [',
      "      1,",
      "      {",
      '        "k": true',
      "      }",
      "    ]",
      "  },",
      '  "none": null',
      "}",
    ].join("\n"),
  );
});

test("a newline inside a string stays a real line break, indented under its key", () => {
  assert.equal(
    args(renderToolArgs({ source: "line one\nline two" }, 80)),
    ["{", '  "source": "line one', '    line two"', "}"].join("\n"),
  );
});

test("a long value wraps to the width instead of being cut", () => {
  const command = `echo ${"y".repeat(120)}`;
  const lines = plain(renderToolArgs({ command }, 40));
  assert.ok(lines.length > 1, `wrapped over several lines:\n${lines.join("\n")}`);
  for (const line of lines) {
    assert.ok(line.length <= 40, `no line runs past the width: ${JSON.stringify(line)}`);
  }
  const joined = lines.map((line) => line.replace(/^\s+/, "")).join("");
  assert.ok(joined.includes(`echo ${"y".repeat(120)}`), `the whole command:\n${joined}`);
});

test("an empty object and a missing input draw nothing", () => {
  assert.deepEqual(renderToolArgs({}, 80), []);
  assert.deepEqual(renderToolArgs(undefined, 80), []);
  assert.deepEqual(renderToolArgs(null, 80), []);
});
