#!/usr/bin/env node
// Makes the README's tour pictures (assets/tour/*.svg) from real agent-sh
// sessions: agent-sh runs in fish inside a throwaway demo project, ash talks
// to a scripted model on localhost, and each screen is drawn as an SVG from
// the terminal buffer. Needs fish, git and, for the jail picture, bubblewrap
// and nix.
//
//   nix develop -c node scripts/tour-pictures.mjs [scene…]
//
// Scenes: start ask vibe picker card follow-up jail keys colours backend
// (default: all).
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(repo, "package.json"));
const pty = require("node-pty");
const { Terminal } = require("@xterm/headless");
const out = path.join(repo, "assets", "tour");
const FISH = process.env.TOUR_FISH ?? which("fish");

function which(name) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const file = path.join(dir, name);
    try { fs.accessSync(file, fs.constants.X_OK); return file; } catch { /* next */ }
  }
  for (const file of [`/run/current-system/sw/bin/${name}`, `/usr/bin/${name}`]) if (fs.existsSync(file)) return file;
  throw new Error(`${name} not found`);
}

// ── The scripted model ─────────────────────────────────────────────

/** An OpenAI-compatible server answering round by round from `rounds`
 *  (each an assistant delta: { content } or { tool_calls }). */
async function scriptedModel() {
  let rounds = [];
  let n = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [] }));
        return;
      }
      const delta = rounds[n++] ?? { content: "…" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      // A few chunks, like a real stream.
      const chunks = [
        ...(delta.content ? delta.content.match(/[\s\S]{1,40}/g).map((content) => ({ content })) : []),
        ...(delta.tool_calls ? [{ tool_calls: delta.tool_calls }] : []),
      ];
      for (const d of chunks) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: d }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1840, completion_tokens: 96, total_tokens: 1936 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    script(next) { rounds = next; n = 0; },
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

let callId = 0;
const call = (name, args, content) => ({ ...(content ? { content } : {}), tool_calls: [{ index: 0, id: `call_${++callId}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });

// ── A demo project and an agent-sh session in fish ─────────────────

function demoProject(root) {
  const dir = path.join(root, "projects", "webapp");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "webapp", version: "0.1.0", type: "module",
    scripts: { build: "tsc -p .", test: "node --test" },
  }, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "src", "slugify.js"),
    "export const slugify = (s) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, \"-\");\n");
  fs.writeFileSync(path.join(dir, "README.md"), "# webapp\n");
  const git = (...args) => execFileSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.com", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "first commit");
  return dir;
}

async function session(model, { settings = {}, cols = 96, rows = 34 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sh-tour-"));
  const project = demoProject(root);
  const home = path.join(root, ".agent-sh");
  const config = path.join(root, ".config");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(config, "fish"), { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
    defaultProvider: "local",
    providers: { local: { baseURL: model.url, apiKey: "not-needed", defaultModel: "qwen3-coder", models: ["qwen3-coder", "gpt-oss"] } },
    ...settings,
  }));
  // A plain prompt, no greeting, no suggestions from your own history.
  fs.writeFileSync(path.join(config, "fish", "config.fish"), [
    "set -g fish_greeting",
    "set -g fish_autosuggestion_enabled 0",
    "set -g fish_history ''",
    "function fish_prompt",
    "  set_color cyan; printf '~/projects/%s' (basename $PWD); set_color normal; printf ' ❯ '",
    "end",
    `cd ${project}`,
  ].join("\n") + "\n");

  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_API_KEY$|^ANTHROPIC_|^OPENAI_/.test(k)));
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  const p = pty.spawn(process.execPath,
    ["--import", "tsx", "src/cli/index.ts", "--shell", FISH, "--backend", "ash"],
    { cols, rows, cwd: repo, env: { ...env, HOME: root, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", LANGUAGE: "en", npm_config_update_notifier: "false", GIT_PAGER: "cat", TERM: "xterm-256color", COLORTERM: "truecolor", XDG_CONFIG_HOME: config, AGENT_SH_HOME: home, AGENT_SH_NO_AUTO_UPDATE: "1" } });
  let last = Date.now();
  p.onData((d) => { last = Date.now(); term.write(d); });
  term.onData((d) => p.write(d));

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    term, project, home: root,
    /** The row the cursor is on, as styled runs. */
    cursorLine: () => readRows(term, term.buffer.active.cursorY, term.buffer.active.cursorY + 1)[0],
    /** Wait until the screen has been quiet for `quiet` ms. */
    async settle(quiet = 900, max = 30_000) {
      const start = Date.now();
      await sleep(150);
      while (Date.now() - last < quiet && Date.now() - start < max) await sleep(100);
    },
    async type(text, wait = 25) { for (const ch of text) { p.write(ch); await sleep(wait); } },
    async key(seq, wait = 350) { p.write(seq); await sleep(wait); },
    async close() {
      p.write("\x1b");
      await sleep(300);
      p.write("exit\r");
      await sleep(800);
      try { p.kill(); } catch { /* gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

// ── Terminal buffer → SVG ──────────────────────────────────────────

const THEME = {
  bg: "#0d1117", fg: "#c9d1d9", bar: "#161b22", border: "#30363d", title: "#8b949e",
  ansi: ["#484f58", "#ff7b72", "#3fb950", "#d29922", "#58a6ff", "#bc8cff", "#39c5cf", "#b1bac4",
         "#6e7681", "#ffa198", "#56d364", "#e3b341", "#79c0ff", "#d2a8ff", "#56d4dd", "#f0f6fc"],
};
function palette(i) {
  if (i < 16) return THEME.ansi[i];
  if (i < 232) {
    const c = i - 16, v = (x) => (x === 0 ? 0 : 55 + x * 40);
    return rgb((v(Math.floor(c / 36)) << 16) | (v(Math.floor(c / 6) % 6) << 8) | v(c % 6));
  }
  const g = 8 + (i - 232) * 10;
  return rgb((g << 16) | (g << 8) | g);
}
const rgb = (n) => `#${n.toString(16).padStart(6, "0")}`;
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The cells of rows [from, to) as styled runs. */
function readRows(term, from, to) {
  const buffer = term.buffer.active;
  const cell = buffer.getNullCell();
  const lines = [];
  for (let y = from; y < to; y++) {
    const line = buffer.getLine(buffer.viewportY + y);
    const runs = [];
    if (line) {
      for (let x = 0; x < term.cols; x++) {
        line.getCell(x, cell);
        const width = cell.getWidth();
        if (width === 0) continue;
        let fg = cell.isFgDefault() ? THEME.fg : cell.isFgRGB() ? rgb(cell.getFgColor()) : palette(cell.getFgColor());
        let bg = cell.isBgDefault() ? null : cell.isBgRGB() ? rgb(cell.getBgColor()) : palette(cell.getBgColor());
        if (cell.isInverse()) [fg, bg] = [bg ?? THEME.bg, fg];
        const style = { fg, bg, bold: !!cell.isBold(), dim: !!cell.isDim(), italic: !!cell.isItalic(), underline: !!cell.isUnderline() };
        const key = JSON.stringify(style);
        const chars = cell.getChars() || " ";
        const prev = runs.at(-1);
        if (prev && prev.key === key && width === 1 && prev.narrow) { prev.text += chars; prev.cols += 1; }
        else runs.push({ key, style, text: chars, x, cols: width, narrow: width === 1 });
      }
    }
    lines.push(runs);
  }
  return lines;
}

const CW = 8.4, LH = 18, FS = 14, PAD = 14, BAR = 30;
const FONT = "ui-monospace, 'SFMono-Regular', 'JetBrains Mono', 'DejaVu Sans Mono', Menlo, Consolas, monospace";

/** One terminal window as SVG: `lines` from readRows, a title in the bar. */
function svgWindow(lines, title, cols) {
  const width = Math.ceil(cols * CW + PAD * 2);
  const height = BAR + PAD + lines.length * LH + PAD - 4;
  const parts = [];
  lines.forEach((runs, row) => {
    const y = BAR + PAD + row * LH;
    for (const run of runs) {
      const x = PAD + run.x * CW;
      if (run.style.bg) parts.push(`<rect x="${x.toFixed(1)}" y="${y - 1}" width="${(run.cols * CW).toFixed(1)}" height="${LH}" fill="${run.style.bg}"/>`);
      if (!run.text.trim()) continue;
      const attrs = [
        `x="${x.toFixed(1)}"`, `y="${y + 13}"`, `fill="${run.style.fg}"`,
        run.narrow && run.text.length > 1 ? `textLength="${(run.cols * CW).toFixed(1)}" lengthAdjust="spacingAndGlyphs"` : "",
        run.style.bold ? `font-weight="700"` : "", run.style.dim ? `opacity="0.6"` : "",
        run.style.italic ? `font-style="italic"` : "", run.style.underline ? `text-decoration="underline"` : "",
      ].filter(Boolean).join(" ");
      parts.push(`<text ${attrs}>${esc(run.text)}</text>`);
    }
  });
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">`,
    `<rect width="${width}" height="${height}" rx="10" fill="${THEME.bg}" stroke="${THEME.border}"/>`,
    `<path d="M0 10a10 10 0 0 1 10-10h${width - 20}a10 10 0 0 1 10 10v${BAR - 10}h-${width}z" fill="${THEME.bar}"/>`,
    `<line x1="0" y1="${BAR}" x2="${width}" y2="${BAR}" stroke="${THEME.border}"/>`,
    `<text x="${width / 2}" y="${BAR / 2 + 5}" text-anchor="middle" fill="${THEME.title}" font-family="${FONT}" font-size="12">${esc(title)}</text>`,
    `<g font-family="${FONT}" font-size="${FS}" xml:space="preserve">`,
    ...parts,
    `</g>`,
    `</svg>`,
  ].join("\n") + "\n";
}

/** The visible screen without blank rows at the top and bottom. */
function screenLines(term, { from = 0, to = term.rows } = {}) {
  const lines = readRows(term, from, to);
  const blank = (runs) => runs.every((r) => !r.text.trim() && !r.style.bg);
  while (lines.length && blank(lines[0])) lines.shift();
  while (lines.length && blank(lines.at(-1))) lines.pop();
  return lines;
}

function save(name, svg) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `${name}.svg`), svg);
  console.log(`wrote assets/tour/${name}.svg`);
}

// ── Scenes ─────────────────────────────────────────────────────────

/** Rows of { keys, runs, caption, keyFg? } as lines: the keys on the left
 *  (in keyFg, else yellow), the captured prompt line, a caption on the right. */
function annotated(rows) {
  const keyCols = Math.max(...rows.map((r) => [...r.keys].length)) + 3;
  const used = (runs) => runs.filter((r) => r.text.trim() || r.style.bg).reduce((end, r) => Math.max(end, r.x + r.cols), 0);
  const captionAt = keyCols + Math.max(...rows.map((r) => used(r.runs))) + 4;
  const muted = { fg: THEME.ansi[8], bg: null, bold: false, dim: false, italic: false, underline: false };
  const keys = { ...muted, fg: THEME.ansi[3], bold: true };
  const lines = rows.map(({ keys: k, runs, caption, keyFg }) => [
    { style: keyFg ? { ...keys, fg: keyFg } : keys, text: k, x: 1, cols: [...k].length, narrow: false },
    ...runs.map((r) => ({ ...r, x: r.x + keyCols })),
    ...(caption ? [{ style: muted, text: caption, x: captionAt, cols: [...caption].length, narrow: false }] : []),
  ]);
  return { lines, cols: captionAt + Math.max(...rows.map((r) => [...(r.caption ?? "")].length)) + 1 };
}

const TITLE = "agent-sh · fish · ~/projects/webapp";
const LEFT = "\x1b[D", DOWN = "\x1b[B", ESC = "\x1b";
const usedCols = (lines) => lines.reduce((m, runs) => Math.max(m, ...runs.filter((r) => r.text.trim()).map((r) => r.x + r.cols)), 0);
const shot = (name, s, minCols = 72) => {
  const lines = screenLines(s.term);
  save(name, svgWindow(lines, TITLE, Math.max(minCols, usedCols(lines) + 1)));
};
const opened = async (model, options) => {
  const s = await session(model, options);
  await s.settle(1500, 20_000);
  return s;
};
const clear = async (s) => { await s.type("clear\r"); await s.settle(600); };

/** git push fails; asked why, the agent explains and stages the fix. */
async function askWhy(model, name, settings = {}) {
  model.script([
    call("suggest_command", { command: "git remote add origin git@github.com:you/webapp.git" },
      "`git push` has nowhere to go: this repository has no remote yet, so Git does not know " +
      "where `main` should be pushed.\n\nAdd one; then `git push -u origin main` makes it the default for later pushes."),
    { content: "Staged at your prompt: check the URL, then press Enter." },
  ]);
  const s = await opened(model, { settings });
  await clear(s);
  await s.type("git push\r");
  await s.settle();
  await s.type(">");
  await s.settle(400);
  await s.type("why did that fail?");
  await s.key("\r");
  await s.settle(1500);
  shot(name, s);
  await s.close();
}

const scenes = {
  async start(model) {
    const s = await opened(model);
    shot("start", s);
    await s.close();
  },

  ask: (model) => askWhy(model, "ask"),

  /** The same question in the vibe theme (/theme). */
  vibe: (model) => askWhy(model, "vibe", { theme: "vibe" }),

  async picker(model) {
    const s = await opened(model);
    await s.type(">");
    await s.settle(400);
    const rows = [{ keys: ">", runs: s.cursorLine(), caption: "the agent prompt: backend (model), access" }];
    for (const [keys, key, caption] of [
      ["←", LEFT, "↑↓ picks the model"],
      ["← ←", LEFT, "↑↓ access: rw read-write …"],
      ["    ↓", DOWN, "… r read-only …"],
      ["    ↓", DOWN, "… j jailed in this project"],
      ["    ↓", DOWN, null],
      ["← ← ←", LEFT, "↑↓ terminal history on / off"],
      ["← ← ← ←", LEFT, "↑↓ follow-up: direct / interactive"],
    ]) {
      await s.key(key);
      if (caption) rows.push({ keys, runs: s.cursorLine(), caption });
    }
    await s.key(ESC);
    const { lines, cols } = annotated(rows);
    save("picker", svgWindow(lines, "the ← picker", cols));
    await s.close();
  },

  async card(model) {
    const s = await opened(model, { settings: { agentModes: { ">": { followUp: "interactive" } } } });
    await clear(s);
    await s.type(">");
    await s.settle(400);
    await s.key(LEFT);
    await s.key("\r");
    await s.settle(800);
    shot("card", s);
    await s.close();
  },

  async "follow-up"(model) {
    model.script([
      call("suggest_command", { command: "npm install --save-dev typescript" },
        "The build script runs `tsc`, but TypeScript is not installed in this project, so the shell " +
        "could not find it (exit 127). Install it as a dev dependency, then build again:"),
      { content: "Staged: press Enter to install it." },
    ]);
    const s = await opened(model, { settings: { agentModes: { ">": { followUp: "interactive" } } } });
    await clear(s);
    await s.type(">");
    await s.settle(400);
    await s.type("!npm run build");
    await s.key("\r");
    await s.settle(1500, 30_000);
    shot("follow-up", s);
    await s.close();
  },

  async jail(model) {
    // ~ is the session's throwaway HOME, so a jail that failed to refuse the
    // ~/.npmrc write would change nothing of yours.
    model.script([
      call("bash", { command: "nix run nixpkgs#jq -- -r .version package.json" }, "jq is not installed here; I'll run it through nix."),
      call("write_file", { path: "~/.npmrc", content: "save-exact=true\n" }),
      call("write_file", { path: ".npmrc", content: "save-exact=true\n" }),
      { content: "The version is **0.1.0**.\n\n`~/.npmrc` is outside the jail, so `save-exact=true` went into this project's `.npmrc` instead." },
    ]);
    const s = await opened(model, { settings: { agentModes: { ">": { jail: true } } } });
    await clear(s);
    await s.type(">");
    await s.settle(400);
    await s.type("which version is this? and make npm save exact versions");
    await s.key("\r");
    await s.settle(2500, 120_000);
    const escaped = fs.existsSync(path.join(s.home, ".npmrc"));
    shot("jail", s);
    await s.close();
    if (escaped) throw new Error("the jail let ~/.npmrc be written");
  },

  async keys(model) {
    const s = await opened(model, { settings: { agentModes: MORE_KEYS } });
    const rows = [];
    for (const [key, query, fg, caption] of [
      [">", "fix the failing test", THEME.ansi[3], "the agent: reads, writes, runs"],
      ["?", "what did I just run", THEME.ansi[14], "built in: explains your terminal, from its text"],
      ["#", "what does tar -xzf do", THEME.ansi[5], "read-only: looks around, stages commands"],
    ]) {
      await s.type(key);
      await s.settle(400);
      await s.type(query);
      await s.settle(300);
      rows.push({ keys: key, keyFg: fg, runs: s.cursorLine(), caption });
      await s.key(ESC);
      await s.settle(400);
    }
    const { lines, cols } = annotated(rows);
    save("keys", svgWindow(lines, "each key, its own colour", cols));
    await s.close();
  },

  async colours(model) {
    const message = "slugify: strip dashes at the start and end";
    model.script([
      { content: `From the diff above:\n\n    ${message}\n\n\`.replace(/^-|-$/g, "")\` drops the dash that a leading or trailing \`!\` left behind.` },
      call("suggest_command", { command: `git commit -m "${message}" src/slugify.js` },
        "Name the file and only it is committed, whatever else is staged:"),
      { content: "Staged at your prompt." },
    ]);
    const s = await opened(model, { settings: { agentModes: MORE_KEYS }, cols: 104, rows: 44 });
    const file = path.join(s.project, "src", "slugify.js");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(`"-");`, `"-").replace(/^-|-$/g, "");`));
    await clear(s);
    await s.type("git diff\r");
    await s.settle();
    for (const [key, query] of [["#", "a commit message for this?"], ["?", "how do I commit just this file?"]]) {
      await s.type(key);
      await s.settle(400);
      await s.type(query);
      await s.key("\r");
      await s.settle(1500);
      if (key === "#") { await s.key(ESC); await s.settle(400); }
    }
    shot("colours", s);
    await s.close();
  },

  /** /backend sets up a free key, and the menu shows it at once. */
  async backend(model) {
    const s = await opened(model, { settings: { agentModes: { "#": ">", "-": { label: "claude", backend: "claude-code" } } } });
    await clear(s);
    await s.type(">");
    await s.settle(400);
    await s.type("/backend");
    await s.key("\r", 600);
    await s.type("@");
    await s.key("\r", 600);
    await s.type("acc");
    await s.key("\r", 600);
    await s.key(DOWN);
    await s.key("\r", 900);
    await s.settle(600);
    await s.type("/backend");
    await s.key("\r", 600);
    await s.settle(600);
    shot("backend", s);
    await s.key(ESC);
    await s.close();
  },
};

/** One more key, as /backend # (or settings.json) might add it; ? is built in. */
const MORE_KEYS = {
  "#": { label: "look", readOnly: true },
};

const wanted = process.argv.slice(2);
const model = await scriptedModel();
try {
  for (const [name, scene] of Object.entries(scenes)) {
    if (wanted.length && !wanted.includes(name)) continue;
    await scene(model);
  }
} finally {
  model.close();
}
process.exit(0);
