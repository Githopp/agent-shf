/** Text from outside on its way to the terminal: colours stay, controls go. */
import test from "node:test";
import assert from "node:assert/strict";
import { settledOutputLine, stripCursorControls, stripTerminalControls } from "../../src/utils/ansi.js";

test("stripTerminalControls keeps colours, tabs and newlines", () => {
  const coloured = "\x1b[1;31mred\x1b[0m\tname\n\x1b[38;5;42mgreen\x1b[m \x1b[38:2::1:2:3mtrue colour\x1b[0m 😀 é";
  assert.equal(stripTerminalControls(coloured), coloured);
});

test("stripTerminalControls drops what acts on the terminal", () => {
  for (const [what, sequence] of Object.entries({
    "clipboard, ended by BEL": "\x1b]52;c;aGVsbG8=\x07",
    "title, ended by ST": "\x1b]0;other title\x1b\\",
    "clear screen": "\x1b[2J\x1b[H",
    "alternate screen": "\x1b[?1049h",
    "keyboard mode, which also ends in m": "\x1b[>4;1m",
    "device control string": "\x1bP$q\"p\x1b\\",
    "kitty image": "\x1b_Gf=100;AAAA\x1b\\",
    "reset": "\x1bc",
    "charset, as tput sgr0 prints it": "\x1b(B",
    "8-bit CSI": "\u009b",
    "bell, backspace, delete": "\x07\b\x7f",
  })) assert.equal(stripTerminalControls(`before${sequence}after`), "beforeafter", what);
});

test("dropping one sequence does not put another one together", () => {
  for (const text of ["\x1b\x1b[2J[2J", "\x1b\x1b]52;c;QQ==\x07]52;c;QQ==\x07", "\x1b\x00[2J", "\x1b\u009b2J", "\x1b[\x1b[2J", "\x1b]0;\x1b[31m\x1b]52;c;QQ==\x07"]) {
    const left = stripTerminalControls(text).replace(/\x1b\[[0-9;:]*m/g, "");
    assert.doesNotMatch(left, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/, JSON.stringify(text));
  }
});

test("an open sequence hides its own line only, and colours keep their place", () => {
  assert.equal(stripTerminalControls("one\x1b]52;c;QQ\ntwo"), "one\ntwo");
  assert.equal(stripCursorControls("\x1b]0;\x1b[31mtitle\x07a\x1b[32mb"), "\x1b[31mtitlea\x1b[32mb");
});

test("settledOutputLine shows what the terminal would be left with", () => {
  assert.equal(settledOutputLine("10%\r50%\r100%"), "100%", "the last state of a progress bar");
  assert.equal(settledOutputLine("done\r"), "done");
  assert.equal(settledOutputLine("done\r\x1b[K"), "done", "a state that only clears the line shows nothing new");
  assert.equal(settledOutputLine("N\bNA\bAM\bME\bE _\bfile"), "NAME file", "overstruck letters of a man page");
  assert.equal(settledOutputLine("col1\tcol2"), "col1\tcol2");
  assert.equal(settledOutputLine("\r\r"), "");
  const begin = Date.now();
  assert.equal(settledOutputLine("x" + "\b".repeat(50_000) + "\r".repeat(50_000)), "");
  assert.equal(settledOutputLine("x" + "\r".repeat(50_000)), "x");
  assert.ok(Date.now() - begin < 1000, "a hostile line does not hold the terminal up");
});
