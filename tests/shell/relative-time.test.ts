import test from "node:test";
import assert from "node:assert/strict";
import { relativeTime } from "../../src/shell/relative-time.js";

/** A local-time timestamp (new Date(y, month, d, h, min)) — no timezone surprises. */
const at = (y: number, month: number, d: number, h = 0, min = 0): number =>
  new Date(y, month, d, h, min).getTime();

test("under a minute: just now — and a future time too (a clock's skew)", () => {
  const now = at(2026, 11, 12, 12, 0);
  assert.equal(relativeTime(now, now), "just now");
  assert.equal(relativeTime(now - 30_000, now), "just now");
  assert.equal(relativeTime(now - 59_000, now), "just now");
  assert.equal(relativeTime(now + 60_000, now), "just now");
});

test("minutes and hours ago", () => {
  const now = at(2026, 11, 12, 12, 0);
  assert.equal(relativeTime(now - 60_000, now), "1 min ago");
  assert.equal(relativeTime(now - 5 * 60_000, now), "5 min ago");
  assert.equal(relativeTime(now - 59 * 60_000, now), "59 min ago");
  assert.equal(relativeTime(now - 3_600_000, now), "1 h ago");
  assert.equal(relativeTime(now - 3 * 3_600_000, now), "3 h ago");
  assert.equal(relativeTime(now - 23 * 3_600_000, now), "23 h ago");
});

test("yesterday is the calendar day before, even more than 24 h ago", () => {
  const now = at(2026, 11, 12, 12, 0); // noon on Dec 12
  assert.equal(relativeTime(at(2026, 11, 11, 11, 0), now), "yesterday", "25 h ago, yesterday's calendar day");
  assert.equal(relativeTime(at(2026, 11, 11, 13, 0), now), "23 h ago", "under 24 h stays hours, not yesterday");
  assert.equal(relativeTime(at(2026, 11, 12, 0, 30), now), "11 h ago", "earlier today is hours too");
});

test("older than yesterday: the date, with the year when it is not this one", () => {
  const now = at(2026, 11, 12, 12, 0);
  assert.equal(relativeTime(at(2026, 11, 10, 12, 0), now), "Dec 10");
  assert.equal(relativeTime(at(2026, 11, 1, 12, 0), now), "Dec 1");
  assert.equal(relativeTime(at(2026, 0, 5, 12, 0), now), "Jan 5", "same year, no year shown");
  assert.equal(relativeTime(at(2025, 11, 12, 12, 0), now), "Dec 12, 2025", "another year says so");
});
