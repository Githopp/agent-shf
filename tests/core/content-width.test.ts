import test from "node:test";
import assert from "node:assert/strict";

const { MarkdownRenderer, contentWidthCap, MAX_CONTENT_WIDTH } = await import("../../src/utils/markdown.js");

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const prose = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");

function widest(renderer: InstanceType<typeof MarkdownRenderer>): number {
  renderer.push(prose + "\n");
  renderer.flush();
  return Math.max(...renderer.drainLines().map((l) => strip(l).trimEnd().length));
}

test("contentWidthCap: full, unset and junk mean no cap", () => {
  assert.equal(contentWidthCap("full"), Infinity);
  assert.equal(contentWidthCap(undefined), Infinity);
  assert.equal(contentWidthCap("wide"), Infinity);
  assert.equal(contentWidthCap(5), Infinity, "below the minimum is ignored");
  assert.equal(contentWidthCap(Number.NaN), Infinity);
});

test("contentWidthCap: a number of 20 or more is the cap", () => {
  assert.equal(contentWidthCap(20), 20);
  assert.equal(contentWidthCap(120), 120);
  assert.equal(contentWidthCap(99.7), 99);
});

test("MarkdownRenderer keeps the old 90-column cap when given no cap", () => {
  assert.ok(widest(new MarkdownRenderer(200)) <= MAX_CONTENT_WIDTH + 2);
});

test("MarkdownRenderer with no cap wraps prose at the full width", () => {
  const w = widest(new MarkdownRenderer(200, Infinity));
  assert.ok(w > MAX_CONTENT_WIDTH + 2, `prose should use more than 90 columns, got ${w}`);
  assert.ok(w <= 200, `prose must stay within the width, got ${w}`);
});

test("MarkdownRenderer with a numeric cap wraps at that cap", () => {
  const w = widest(new MarkdownRenderer(200, 60));
  assert.ok(w <= 62 && w > 40, `prose should wrap near 60 columns, got ${w}`);
});
