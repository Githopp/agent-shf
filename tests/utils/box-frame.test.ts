import test from "node:test";
import assert from "node:assert/strict";
import { renderBoxFrame } from "../../src/utils/box-frame.js";
import { stripAnsi, visibleLen } from "../../src/utils/ansi.js";

test("bottomRight sits at the right of the bottom border, and the border keeps its width", () => {
  const rows = renderBoxFrame(["what is it"], { width: 30, bottomRight: "12s" }).map(stripAnsi);
  const bottom = rows.at(-1)!;
  assert.match(bottom, /^╰─+ 12s ╯$/);
  assert.equal(visibleLen(bottom), 30);
  assert.equal(visibleLen(rows[0]!), 30, "the top border is as wide");
});

test("bottomRight is left out when the border has no room for it", () => {
  const rows = renderBoxFrame(["x"], { width: 8, bottomRight: "1h 12m" }).map(stripAnsi);
  assert.equal(rows.at(-1), "╰──────╯");
});

test("without bottomRight the bottom border is plain", () => {
  const rows = renderBoxFrame(["x"], { width: 10 }).map(stripAnsi);
  assert.equal(rows.at(-1), "╰────────╯");
});
