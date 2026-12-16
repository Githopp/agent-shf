/**
 * Unit tests for src/shell/window-title.ts.
 *
 * WindowTitle is pure — strings in, strings out — so these drive it directly:
 * what the shell writes as a title, what the terminal is handed instead, and
 * what survives a sequence split across PTY chunks.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { WindowTitle } from "../../src/shell/window-title.js";

const BEL = "\x07";
const ST = "\x1b\\";

/** OSC `num` carrying `text`, ended the given way. */
function osc(num: number, text: string, terminator = BEL): string {
  return `\x1b]${num};${text}${terminator}`;
}

test("OSC 0 with BEL is rewritten to carry the mark, same number and terminator", () => {
  const t = new WindowTitle();
  assert.equal(t.rewrite(osc(0, "/home/me/src")), osc(0, "ash · /home/me/src"));
  assert.equal(t.current(), "ash · /home/me/src");
});

test("OSC 2 with BEL is rewritten to carry the mark", () => {
  const t = new WindowTitle();
  assert.equal(t.rewrite(osc(2, "vim README.md")), osc(2, "ash · vim README.md"));
  assert.equal(t.current(), "ash · vim README.md");
});

test("OSC 0 with ST is rewritten, and keeps ST as its terminator", () => {
  const t = new WindowTitle();
  assert.equal(t.rewrite(osc(0, "~/proj", ST)), `\x1b]0;ash · ~/proj${ST}`);
  assert.equal(t.current(), "ash · ~/proj");
});

test("OSC 2 with ST is rewritten, and keeps ST as its terminator", () => {
  const t = new WindowTitle();
  assert.equal(t.rewrite(osc(2, "fish", ST)), `\x1b]2;ash · fish${ST}`);
});

test("text before and after a title sequence is untouched", () => {
  const t = new WindowTitle();
  const input = `\x1b[1mbefore\x1b[0m ${osc(0, "~/x")}after\r\n`;
  assert.equal(
    t.rewrite(input),
    `\x1b[1mbefore\x1b[0m ${osc(0, "ash · ~/x")}after\r\n`,
  );
});

test("every title sequence in one chunk is rewritten, and the last one wins", () => {
  const t = new WindowTitle();
  const input = osc(0, "one") + "x" + osc(2, "two");
  assert.equal(t.rewrite(input), osc(0, "ash · one") + "x" + osc(2, "ash · two"));
  assert.equal(t.current(), "ash · two");
});

test("a title sequence split across two chunks is joined before rewriting", () => {
  const t = new WindowTitle();
  assert.equal(t.rewrite("\x1b]0;/home/"), "");
  assert.equal(t.rewrite(`me${BEL}ls\r\n`), osc(0, "ash · /home/me") + "ls\r\n");
  assert.equal(t.current(), "ash · /home/me");
});

test("a title sequence split across three chunks, the first cut right after ESC", () => {
  const t = new WindowTitle();
  assert.equal(t.rewrite("abc\x1b"), "abc");
  assert.equal(t.rewrite("]2;ti"), "");
  assert.equal(t.rewrite(`tle${BEL}def`), osc(2, "ash · title") + "def");
  assert.equal(t.current(), "ash · title");
});

test("a chunk ending in ESC ] or ESC ]0 waits for the rest", () => {
  const t = new WindowTitle();
  assert.equal(t.rewrite("a\x1b]"), "a");
  assert.equal(t.rewrite("0;title"), "");
  assert.equal(t.rewrite(BEL + "b"), osc(0, "ash · title") + "b");
});

test("OSC 1 (icon name) passes through untouched and does not set the title", () => {
  const t = new WindowTitle();
  const input = osc(1, "my-icon");
  assert.equal(t.rewrite(input), input);
  assert.equal(t.current(), "ash");
});

test("other OSCs pass through untouched", () => {
  const t = new WindowTitle();
  const cwd = osc(7, "file://host/home/me");
  const link = `\x1b]8;;http://example.com${BEL}link\x1b]8;;${BEL}`;
  const marker = `\x1b]9999;id=x;PROMPT;0${BEL}`;
  assert.equal(t.rewrite(cwd + link + marker), cwd + link + marker);
  assert.equal(t.current(), "ash");
});

test("a chunk without ESC comes back unchanged", () => {
  const t = new WindowTitle();
  const input = "plain text\r\n\x1b[31mred\x1b[0m and a lone \x07\n";
  assert.equal(t.rewrite(input), input);
});

test("busy and idle titles with no shell title yet", () => {
  const t = new WindowTitle();
  assert.equal(t.current(), "ash");
  assert.equal(t.setBusy(true), osc(2, "✳ ash"));
  assert.equal(t.current(), "✳ ash");
  assert.equal(t.setBusy(false), osc(2, "ash"));
  assert.equal(t.current(), "ash");
});

test("busy and idle titles carry the shell's title once it sets one", () => {
  const t = new WindowTitle();
  t.rewrite(osc(0, "~/proj"));
  assert.equal(t.setBusy(true), osc(2, "✳ ash · ~/proj"));
  assert.equal(t.current(), "✳ ash · ~/proj");
  assert.equal(t.setBusy(false), osc(2, "ash · ~/proj"));
  assert.equal(t.current(), "ash · ~/proj");
});

test("a title the shell sets mid-turn keeps the busy sign, and idle has the new title", () => {
  const t = new WindowTitle();
  t.setBusy(true);
  assert.equal(t.rewrite(osc(0, "cargo build")), osc(0, "✳ ash · cargo build"));
  assert.equal(t.setBusy(false), osc(2, "ash · cargo build"));
});

test("an empty title counts as no title", () => {
  const t = new WindowTitle();
  assert.equal(t.rewrite(osc(0, "~")), osc(0, "ash · ~"));
  assert.equal(t.rewrite(osc(0, "")), osc(0, "ash"));
  assert.equal(t.current(), "ash");
});

test("an unterminated sequence longer than 4096 chars is passed through, not buffered", () => {
  const t = new WindowTitle();
  const tooLong = `\x1b]0;${"a".repeat(5000)}`;
  assert.equal(t.rewrite(tooLong), tooLong);
  // Nothing was held back: the next chunk is not glued onto it.
  assert.equal(t.rewrite("tail"), "tail");
  assert.equal(t.current(), "ash");
});

test("an unterminated sequence below the limit is still buffered and completed", () => {
  const t = new WindowTitle();
  const text = "a".repeat(4000);
  assert.equal(t.rewrite(`\x1b]2;${text}`), "");
  assert.equal(t.rewrite(BEL), osc(2, `ash · ${text}`));
});

test("enabled: false passes a title sequence through and remembers nothing", () => {
  const t = new WindowTitle({ enabled: false });
  const title = osc(0, "/home/me/src");
  assert.equal(t.rewrite(title), title);
  assert.equal(t.current(), "ash");
});

test("enabled: false passes a split title sequence through, buffering nothing", () => {
  const t = new WindowTitle({ enabled: false });
  const first = "\x1b]0;/home/";
  const second = `me${BEL}ls\r\n`;
  assert.equal(t.rewrite(first), first);
  assert.equal(t.rewrite(second), second);
  assert.equal(t.current(), "ash");
});

test("enabled: false leaves setBusy with nothing to write", () => {
  const t = new WindowTitle({ enabled: false });
  t.rewrite(osc(2, "~/proj"));
  assert.equal(t.setBusy(true), "");
  assert.equal(t.setBusy(false), "");
  assert.equal(t.current(), "ash");
});

test("an open mode puts its sign and label in the title", () => {
  const t = new WindowTitle();
  t.rewrite(osc(0, "fish ~/projects"));
  assert.equal(t.setMode({ sign: "?", label: "history" }), osc(2, "ash ? history · fish ~/projects"));
  assert.equal(t.current(), "ash ? history · fish ~/projects");
});

test("busy and idle titles carry the mode once it is open", () => {
  const t = new WindowTitle();
  t.rewrite(osc(0, "fish ~/projects"));
  t.setMode({ sign: "?", label: "history" });
  assert.equal(t.setBusy(true), osc(2, "✳ ash ? history · fish ~/projects"));
  assert.equal(t.current(), "✳ ash ? history · fish ~/projects");
  assert.equal(t.setBusy(false), osc(2, "ash ? history · fish ~/projects"));
});

test("a mode without a label shows its sign alone", () => {
  const t = new WindowTitle();
  t.rewrite(osc(0, "fish ~/projects"));
  assert.equal(t.setMode({ sign: "?" }), osc(2, "ash ? · fish ~/projects"));
  assert.equal(t.current(), "ash ? · fish ~/projects");
});

test("a mode before the shell set a title has no ` · ` part", () => {
  const t = new WindowTitle();
  assert.equal(t.setMode({ sign: "?", label: "history" }), osc(2, "ash ? history"));
  assert.equal(t.current(), "ash ? history");
  assert.equal(t.setBusy(true), osc(2, "✳ ash ? history"));
  assert.equal(t.setBusy(false), osc(2, "ash ? history"));
});

test("setMode(null) takes the mode out of the title again", () => {
  const t = new WindowTitle();
  t.rewrite(osc(0, "vim README.md"));
  t.setMode({ sign: "?", label: "history" });
  assert.equal(t.setMode(null), osc(2, "ash · vim README.md"));
  assert.equal(t.current(), "ash · vim README.md");
});

test("setting the mode already shown has nothing to write", () => {
  const t = new WindowTitle();
  assert.equal(t.setMode({ sign: "?", label: "history" }), osc(2, "ash ? history"));
  assert.equal(t.setMode({ sign: "?", label: "history" }), "");
  assert.equal(t.setMode({ sign: "?", label: "explain" }), osc(2, "ash ? explain"));
  assert.equal(t.setMode(null), osc(2, "ash"));
  assert.equal(t.setMode(null), "");
});

test("a shell title sequence after setMode carries the mode, and drops it after null", () => {
  const t = new WindowTitle();
  t.setMode({ sign: "?", label: "history" });
  assert.equal(t.rewrite(osc(0, "fish ~/proj")), osc(0, "ash ? history · fish ~/proj"));
  assert.equal(t.rewrite(osc(2, "make", ST)), `\x1b]2;ash ? history · make${ST}`);
  t.setMode(null);
  assert.equal(t.rewrite(osc(0, "fish ~/proj")), osc(0, "ash · fish ~/proj"));
});

test("control characters in the sign and label are stripped", () => {
  const t = new WindowTitle();
  t.rewrite(osc(0, "fish"));
  const sign = "?\x07\x1b";
  const label = "hist\x07ory\x1b]2;evil\x7f";
  assert.equal(t.setMode({ sign, label }), osc(2, "ash ? history]2;evil · fish"));
  assert.equal(t.current(), "ash ? history]2;evil · fish");
  // Cleaned on the way in, so the same mode with the junk removed is the one shown.
  assert.equal(t.setMode({ sign: "?", label: "history]2;evil" }), "");
});

test("enabled: false leaves setMode with nothing to write", () => {
  const t = new WindowTitle({ enabled: false });
  t.rewrite(osc(2, "~/proj"));
  assert.equal(t.setMode({ sign: "?", label: "history" }), "");
  assert.equal(t.setMode(null), "");
  assert.equal(t.current(), "ash");
});
