/**
 * mode-style: the colour of a mode's key — the setting's name or hex as an
 * SGR, and what a mode falls back on when it chooses none.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { COLOUR_NAMES, defaultColourName, modeColour, parseColour, styledIcon, triggerColour } from "../../src/shell/mode-style.js";
import { palette as p } from "../../src/utils/palette.js";

test("a colour name becomes its SGR, in any case, and grey is gray", () => {
  assert.equal(parseColour("red"), "\x1b[31m");
  assert.equal(parseColour("orange"), "\x1b[38;5;208m");
  assert.equal(parseColour("bright-cyan"), "\x1b[96m");
  assert.equal(parseColour("ORANGE"), "\x1b[38;5;208m");
  assert.equal(parseColour(" Purple "), "\x1b[38;5;141m");
  assert.equal(parseColour("grey"), "\x1b[90m");
  assert.equal(parseColour("gray"), "\x1b[90m");
  for (const [name, sgr] of Object.entries(COLOUR_NAMES)) {
    assert.equal(parseColour(name), sgr, `${name} parses to what the record says`);
  }
});

test("#rgb and #rrggbb become a true-colour SGR; anything else is no colour", () => {
  assert.equal(parseColour("#ff8800"), "\x1b[38;2;255;136;0m");
  assert.equal(parseColour("#FF8800"), "\x1b[38;2;255;136;0m");
  assert.equal(parseColour("#f80"), "\x1b[38;2;255;136;0m");
  assert.equal(parseColour("#000"), "\x1b[38;2;0;0;0m");
  for (const junk of ["", "  ", "oragne", "#ff88", "#gggggg", "ff8800", "38;5;208", "bright orange"]) {
    assert.equal(parseColour(junk), undefined, `no colour from ${JSON.stringify(junk)}`);
  }
});

test("a mode wears its own colour when it has one, else its key's", () => {
  assert.equal(modeColour({ color: "\x1b[38;5;208m" }, "?"), "\x1b[38;5;208m");
  assert.equal(modeColour({}, "?"), triggerColour("?"), "no setting: the key's own");
  assert.equal(modeColour(undefined, "?"), triggerColour("?"), "no mode: the key's own");
  assert.equal(modeColour(undefined, ">"), p.accent, "> takes the theme's accent");
});

test("the icon is drawn in the mode's colour when given, bold, and reset", () => {
  assert.equal(styledIcon("#", "#"), `${triggerColour("#")}\x1b[1m#\x1b[0m`);
  assert.equal(styledIcon("#", "#", "\x1b[38;5;208m"), "\x1b[38;5;208m\x1b[1m#\x1b[0m");
});

test("the colour a key has without a setting is named for the menus and the card", () => {
  assert.equal(defaultColourName("?"), "yellow");
  assert.equal(defaultColourName("#"), "magenta");
  assert.equal(defaultColourName(">"), "cyan (the theme's accent)");
  // Each name is the colour the key actually falls back on.
  for (const key of ["#", "-", "+", ",", "<", "'", "\"", "?", "=", "@"]) {
    assert.equal(parseColour(defaultColourName(key)), triggerColour(key), key);
  }
});
