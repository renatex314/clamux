// Usage metrics, status line, economy hooks, handoff, context profiles and the dashboard tabs.
// Everything runs on synthetic transcripts in a temp HOME: no real Claude Code data.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as pty from "node-pty";
import xterm from "@xterm/headless";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/cli.js");
const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "clx-") : "/tmp/clx-");
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
const fake = path.join(root, "test/fake-claude.mjs");
if (process.platform === "win32") {
  fs.writeFileSync(path.join(bin, "claude.cmd"), `@"${process.execPath}" "${fake}" %*\r\n`);
} else {
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
}
for (const k of ["CLAMUX_NAME", "CLAMUX_ID", "CLAMUX_NOTIFY", "CLAMUX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDECODE"]) delete process.env[k];
process.env.CODEX_HOME = path.join(tmp, ".codex");
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CLAMUX_CLI = cli;
process.env.FAKE_WORK_MS = "300";

const { Clamux } = await import("../dist/index.js");
const U = await import("../dist/usage.js");

const run = (args, opts = {}) =>
  spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", input: opts.input, env: { ...process.env, ...opts.env } });
const hook = (name, payload) => {
  const r = run(["hook"], { input: JSON.stringify(payload), env: { CLAMUX_NAME: name } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY0 = new Date(); DAY0.setHours(0, 0, 0, 0);

// ---------------------------------------------------------------- synthetic transcripts

function writeTranscripts() {
  let t = Math.max(DAY0.getTime() + 60_000, Date.now() - 40 * 60_000);
  const ts = () => new Date((t += 60_000)).toISOString();
  const proj = path.join(tmp, ".claude", "projects", "-work-proj-a");
  fs.mkdirSync(path.join(proj, "s1", "subagents"), { recursive: true });
  const L = [];
  const base = { sessionId: "s1", cwd: "/work/proj-a" };
  const user = (content) => L.push({ ...base, type: "user", timestamp: ts(), message: { role: "user", content } });
  // Claude Code writes one line per content block, each repeating the same usage: counted once.
  const asst = (id, model, usage, content) => {
    const at = ts();
    for (const c of content) L.push({ ...base, type: "assistant", timestamp: at, requestId: "r" + id, message: { id: "m" + id, model, role: "assistant", usage, content: [c] } });
  };
  user("add refundHistory");
  asst(1, "claude-opus-5-5", { input_tokens: 10, cache_creation_input_tokens: 50000, cache_read_input_tokens: 0, output_tokens: 200 },
    [{ type: "thinking", thinking: "" }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "npm test" } }]);
  user([{ type: "tool_result", tool_use_id: "tu1", content: "x".repeat(35000) }]);
  asst(2, "claude-opus-5-5", { input_tokens: 5, cache_creation_input_tokens: 10000, cache_read_input_tokens: 50000, output_tokens: 300 },
    [{ type: "tool_use", id: "tu2", name: "Read", input: { file_path: "/work/proj-a/a.js" } }]);
  user([{ type: "tool_result", tool_use_id: "tu2", content: "short" }]);
  asst(3, "claude-opus-5-5", { input_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 60000, output_tokens: 100 },
    [{ type: "tool_use", id: "tu3", name: "Read", input: { file_path: "/work/proj-a/a.js" } }]);
  user([{ type: "tool_result", tool_use_id: "tu3", content: "short" }]);
  user("now the route");
  asst(4, "claude-sonnet-5-5", { input_tokens: 5, cache_creation_input_tokens: 2000, cache_read_input_tokens: 61000, output_tokens: 400 },
    [{ type: "text", text: "done" }]);
  fs.writeFileSync(path.join(proj, "s1.jsonl"), L.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const sub = [{ ...base, isSidechain: true, type: "assistant", timestamp: ts(), requestId: "rs1",
    message: { id: "ms1", model: "claude-haiku-5-5", usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 500 }, content: [{ type: "text", text: "sub" }] } }];
  fs.writeFileSync(path.join(proj, "s1", "subagents", "agent-1.jsonl"), sub.map((x) => JSON.stringify(x)).join("\n") + "\n");
}

// Same arithmetic as the price table: $ per million tokens.
const M = 1e6;
const opus = (i, cw, cr, o) => (i * 4 + cw * 5 + cr * 0.2 + o * 20) / M;
const EXPECTED = opus(10, 50000, 0, 200) + opus(5, 10000, 50000, 300) + opus(5, 1000, 60000, 100)
  + (5 * 2 + 2000 * 2.5 + 61000 * 0.1 + 400 * 10) / M + (1000 * 0.1 + 500 * 0.5) / M;

describe("usage", () => {
  const cx = new Clamux();
  after(async () => {
    for (const s of cx.list().filter((x) => x.live)) await cx.kill(s.name).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("prices: current models, the Haiku 5.5 long-prompt rate, cache writes", () => {
    const tok = (o) => ({ input: 0, cacheWrite: 0, cw1h: 0, cacheRead: 0, output: 0, ...o });
    assert.equal(U.costOf("claude-opus-5-5", tok({ input: M })), 4);
    assert.equal(U.costOf("claude-sonnet-5-5", tok({ output: M })), 10);
    assert.equal(U.costOf("claude-opus-5-5", tok({ cacheWrite: M })), 5);
    assert.equal(U.costOf("claude-opus-5-5", tok({ cacheWrite: M, cw1h: M })), 8);
    assert.equal(U.costOf("claude-opus-5-5", tok({ cacheRead: M })), 0.2);
    assert.ok(U.priceFor("claude-haiku-5-5", 200_000).input > U.priceFor("claude-haiku-5-5", 50_000).input);
    assert.equal(U.shortModel("claude-opus-5-5"), "opus-5-5");
  });

  test("stats --json: cost, dedupe, tools, re-reads, big results and subagents", () => {
    writeTranscripts();
    const r = run(["stats", "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const rep = JSON.parse(r.stdout);
    assert.ok(Math.abs(rep.total.cost - EXPECTED) < 0.002, `${rep.total.cost} vs ${EXPECTED}`);
    assert.equal(rep.total.requests, 5); // 4 in the conversation (one written as two lines) + 1 subagent
    assert.deepEqual(rep.tools.map((t) => [t.name, t.calls]).sort(), [["Bash", 1], ["Read", 2]]);
    assert.equal(rep.econ.reads, 2);
    assert.equal(rep.econ.rereads, 1);
    assert.equal(rep.econ.bigResults, 1);
    assert.ok(rep.subCost > 0 && rep.subCost < 0.001);
    assert.equal(rep.byProject[0].name, "proj-a");
    assert.deepEqual(rep.byModel.map((m) => m.model), ["opus-5-5", "sonnet-5-5", "haiku-5-5"]);
    const shares = Object.values(rep.econ.shares).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(shares - 1) < 0.01, String(shares));
    // A second scan reads only what was appended (the index is incremental), and the numbers stay the same.
    const again = JSON.parse(run(["stats", "--json"]).stdout);
    assert.equal(again.total.requests, 5);
    // The text report.
    const text = run(["stats"]).stdout;
    assert.match(text, /proj-a/);
    assert.match(text, /Where the limit goes/);
  });

  test("projectWindow: projects the pace to the reset and says when it runs out", () => {
    const H = 3600_000, now = Date.now(), resetsAt = now + 2 * H;
    const pts = [{ t: now - 60 * 60_000, w: { pct: 30, resetsAt } }, { t: now, w: { pct: 60, resetsAt } }];
    const w = U.projectWindow(pts, 5 * H, now);
    assert.equal(w.pct, 60);
    assert.ok(w.projected > 100, String(w.projected));
    assert.ok(w.fullAt && w.fullAt > now && w.fullAt < resetsAt);
    const slow = U.projectWindow([{ t: now - 60 * 60_000, w: { pct: 10, resetsAt } }, { t: now, w: { pct: 12, resetsAt } }], 5 * H, now);
    assert.equal(slow.fullAt, null);
    assert.equal(U.projectWindow([{ t: now - H, w: { pct: 50, resetsAt: now - 1 } }], 5 * H, now).expired, true);
  });

  test("simulateHandoff: saves only when the context grows past the threshold", () => {
    const grow = { sub: false, ctx: [-30, 60, 90, 130, 150, -160, 170, 180, 190, 200] };
    const hi = U.simulateHandoff([grow], 120_000);
    assert.ok(hi.handoffs >= 1 && hi.saving > 0, JSON.stringify(hi));
    assert.equal(U.simulateHandoff([grow], 900_000).handoffs, 0);
    assert.equal(U.simulateHandoff([{ sub: true, ctx: grow.ctx }], 120_000).handoffs, 0);
    const e = U.estimateHandoff(150_000, 1500);
    assert.ok(e.after < e.keep && e.saving > 0.5, JSON.stringify(e));
  });

  test("status line: two lines with context, limits and the handoff hint; records limits and the live file", () => {
    const now = Math.floor(Date.now() / 1000);
    const input = {
      session_id: "s-demo", model: { id: "claude-opus-5-5", display_name: "Opus 5.5" }, cost: { total_cost_usd: 7.41 },
      context_window: { context_window_size: 200000, used_percentage: 65, current_usage: { input_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 129000 } },
      rate_limits: { five_hour: { used_percentage: 40, resets_at: now + 7200 }, seven_day: { used_percentage: 41, resets_at: now + 3 * 86400 } },
    };
    const r = run(["statusline"], { input: JSON.stringify(input), env: { CLAMUX_NAME: "demo" } });
    assert.equal(r.status, 0, r.stderr);
    // Claude Code draws the status line's colours; compare the text.
    const plain = r.stdout.replace(/\x1b\[[0-9;]*m/g, ""); // eslint-disable-line no-control-regex
    const lines = plain.trimEnd().split("\n");
    assert.ok(lines.length >= 2, r.stdout);
    assert.match(lines[0], /demo/);
    assert.match(lines[0], /65%/);
    assert.match(lines[0], /\$7\.41/);
    assert.match(lines[0], /5h 40%/);
    assert.match(lines[0], /week 41%/);
    assert.match(lines[1], /130k in context: \/clamux:handoff/);
    const live = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/usage/live/demo.json"), "utf8"));
    assert.equal(live.ctx, 130005);
    assert.equal(live.cost, 7.41);
    const snaps = fs.readFileSync(path.join(tmp, ".clamux/usage/limits/default.jsonl"), "utf8").trim().split("\n");
    assert.equal(snaps.length, 1);
    // An unchanged reading a moment later is not written again.
    run(["statusline"], { input: JSON.stringify(input), env: { CLAMUX_NAME: "demo" } });
    assert.equal(fs.readFileSync(path.join(tmp, ".clamux/usage/limits/default.jsonl"), "utf8").trim().split("\n").length, 1);
    // card: the same data as a block for /clamux:status.
    const card = run(["card"], { env: { CLAMUX_NAME: "demo" } });
    assert.equal(card.status, 0, card.stderr);
    assert.match(card.stdout, /5h window/);
  });

  test("status line: lists only the sessions of the current session's group", () => {
    const home = path.join(tmp, ".clamux");
    const fake = { a1: "alpha", a2: "alpha", b1: "beta", u1: null };
    fs.mkdirSync(path.join(home, "run"), { recursive: true });
    fs.mkdirSync(path.join(home, "saved"), { recursive: true });
    for (const [n, group] of Object.entries(fake)) {
      fs.writeFileSync(path.join(home, "run", `${n}.json`), JSON.stringify({ pid: process.pid, endpoint: "x", cwd: tmp, startedAt: Date.now() }));
      fs.writeFileSync(path.join(home, "saved", `${n}.json`), JSON.stringify({ cwd: tmp, claudeArgs: [], notify: false, sessionId: null, transcriptPath: null, group, savedAt: Date.now() }));
    }
    try {
      const plain = (name) => run(["statusline"], { input: "{}", env: { CLAMUX_NAME: name } }).stdout.replace(/\x1b\[[0-9;]*m/g, ""); // eslint-disable-line no-control-regex
      const a = plain("a1");
      assert.match(a, /sessions .*a1.*a2/);
      assert.doesNotMatch(a, /b1|u1/);
      // Alone in its group: no sessions line at all.
      assert.doesNotMatch(plain("b1"), /sessions /);
    } finally {
      for (const n of Object.keys(fake)) {
        fs.rmSync(path.join(home, "run", `${n}.json`), { force: true });
        fs.rmSync(path.join(home, "saved", `${n}.json`), { force: true });
        fs.rmSync(path.join(home, "usage", "live", `${n}.json`), { force: true });
      }
    }
  });

  test("limits: an idle session of the same account never makes the meter go back", () => {
    const home = path.join(tmp, ".clamux");
    fs.mkdirSync(path.join(home, "saved"), { recursive: true });
    // Readings are filed under the login of the Claude Code that sends them: its CLAUDE_CONFIG_DIR.
    const twinDir = path.join(home, "accounts", "twin");
    fs.mkdirSync(twinDir, { recursive: true });
    fs.writeFileSync(path.join(home, "accounts.json"), JSON.stringify({ twin: { dir: twinDir } }));
    for (const n of ["twin-new", "twin-old"]) {
      fs.writeFileSync(path.join(home, "saved", `${n}.json`), JSON.stringify({ cwd: tmp, claudeArgs: [], notify: false, sessionId: null, transcriptPath: null, group: "twins", account: "twin", savedAt: Date.now() }));
    }
    const now = Math.floor(Date.now() / 1000);
    const r5 = now + 3 * 3600, r7 = now + 4 * 86400;
    // The idle session's last answer: 5h lower, and resets_at a few seconds off (the same window).
    const say = (name, five, seven, jitter = 0) => {
      const input = { session_id: `s-${name}`, model: { id: "claude-opus-5-5" },
        rate_limits: { five_hour: { used_percentage: five, resets_at: r5 + jitter }, seven_day: { used_percentage: seven, resets_at: r7 + jitter } } };
      const r = run(["statusline"], { input: JSON.stringify(input), env: { CLAMUX_NAME: name, CLAUDE_CONFIG_DIR: twinDir } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.replace(/\x1b\[[0-9;]*m/g, ""); // eslint-disable-line no-control-regex
    };
    const file = path.join(home, "usage", "limits", "twin.jsonl");
    try {
      say("twin-new", 62, 30);
      // 5h old, week newer: each window is judged on its own.
      assert.match(say("twin-old", 48, 31, 7), /5h 62%.*week 31%/);
      assert.match(say("twin-new", 63, 30), /5h 63%.*week 31%/);
      assert.match(say("twin-old", 48, 31, 7), /5h 63%.*week 31%/);
      const st = U.limitStatus("twin");
      assert.equal(st.five.pct, 63);
      assert.equal(st.seven.pct, 31);
      const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.ok(!lines.some((l) => l.five?.pct === 48), JSON.stringify(lines));
      assert.ok(!lines.some((l) => l.seven?.pct === 30 && l.t > lines[0].t), JSON.stringify(lines));
      // Nothing new from either: not written again.
      assert.equal(lines.length, 3, JSON.stringify(lines));

      // A file written before the fix (alternating readings, an earlier window after a later one) reads right too.
      const t0 = Date.now() - 40 * 60_000, R5 = r5 * 1000, R7 = r7 * 1000;
      const dirty = [[62, R5], [48, R5], [63, R5], [48, R5 + 5000], [90, R5 - 5 * 3600_000], [64, R5]]
        .map(([pct, resetsAt], i) => JSON.stringify({ t: t0 + i * 5 * 60_000, five: { pct, resetsAt }, seven: { pct: 30 - i, resetsAt: R7 } }));
      fs.writeFileSync(file, dirty.join("\n") + "\n");
      const d = U.limitStatus("twin");
      assert.equal(d.five.pct, 64);
      assert.equal(d.five.resetsAt, R5);
      assert.equal(d.seven.pct, 30);
      // After the reset a new window starts low again, and that is not stale.
      const after = R5 + 60_000;
      fs.appendFileSync(file, JSON.stringify({ t: after, five: { pct: 2, resetsAt: after + 5 * 3600_000 } }) + "\n");
      const n = U.limitStatus("twin", after + 60_000);
      assert.equal(n.five.pct, 2);
      assert.equal(n.five.expired, false);
    } finally {
      for (const n of ["twin-new", "twin-old"]) {
        fs.rmSync(path.join(home, "saved", `${n}.json`), { force: true });
        fs.rmSync(path.join(home, "usage", "live", `${n}.json`), { force: true });
      }
      fs.rmSync(file, { force: true });
      fs.rmSync(path.join(home, "accounts.json"), { force: true });
      fs.rmSync(path.join(home, "accounts"), { recursive: true, force: true });
    }
  });

  test("limits: one stray source with a later window never freezes the real readings", () => {
    // What happened to default.jsonl: another account's readings (a weekly window that resets later, at 6%) filed in
    // between the real ones, which kept rising. The stray window must not make the real readings stale.
    const now = Date.now();
    const R7 = now + 2 * 86400_000, STRAY = now + 6 * 86400_000;
    const t0 = now - 3 * 3600_000;
    const acct = "mix";
    const file = path.join(tmp, ".clamux", "usage", "limits", `${acct}.jsonl`);
    try {
      let real = 60;
      for (let i = 0; i < 90; i++) {
        const t = t0 + i * 2 * 60_000;
        // The stray source answers far more often than the real one.
        if (i % 5 === 0) U.recordLimits(acct, { t, seven: { pct: real++, resetsAt: R7 } });
        else U.recordLimits(acct, { t, seven: { pct: 6, resetsAt: STRAY + (i % 3) * 1000 } });
      }
      // A long quiet stretch of the real account: the stray window is believed for a while...
      for (let i = 0; i < 10; i++) U.recordLimits(acct, { t: t0 + 180 * 60_000 + i * 3 * 60_000, seven: { pct: 6, resetsAt: STRAY } });
      assert.equal(U.limitStatus(acct, now + 3600_000).seven.pct, 6);
      // ...until the real one rises again: the stray window is dropped for good.
      U.recordLimits(acct, { t: t0 + 215 * 60_000, seven: { pct: real, resetsAt: R7 } });
      for (let i = 0; i < 20; i++) U.recordLimits(acct, { t: t0 + 216 * 60_000 + i * 2 * 60_000, seven: { pct: 6, resetsAt: STRAY } });
      const st = U.limitStatus(acct, now + 3600_000);
      assert.equal(st.seven.pct, real);
      assert.equal(st.seven.resetsAt, R7);

      // A real early reset (only the new window rises, idle sessions redraw the old figure) is followed.
      fs.rmSync(file, { force: true });
      const NEXT = now + 5 * 86400_000;
      U.recordLimits(acct, { t: t0, seven: { pct: 50, resetsAt: R7 } });
      for (let i = 1; i <= 12; i++) {
        U.recordLimits(acct, { t: t0 + i * 2 * 60_000, seven: { pct: i, resetsAt: NEXT } });
        U.recordLimits(acct, { t: t0 + i * 2 * 60_000 + 1000, seven: { pct: 50, resetsAt: R7 } });
      }
      const e = U.limitStatus(acct, t0 + 30 * 60_000);
      assert.equal(e.seven.resetsAt, NEXT);
      assert.equal(e.seven.pct, 12);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  test("status line: readings go to the login of the Claude Code that sends them, never a guessed one", () => {
    const home = path.join(tmp, ".clamux");
    const accounts = path.join(home, "accounts.json");
    const otherDir = path.join(home, "accounts", "other");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(accounts, JSON.stringify({ other: { dir: otherDir } }));
    fs.mkdirSync(path.join(home, "saved"), { recursive: true });
    fs.writeFileSync(path.join(home, "saved", "plain.json"), JSON.stringify({ cwd: tmp, claudeArgs: [], notify: false, sessionId: null, transcriptPath: null, group: null, savedAt: Date.now() }));
    const limits = (a) => path.join(home, "usage", "limits", `${a}.jsonl`);
    const now = Math.floor(Date.now() / 1000);
    const input = JSON.stringify({ session_id: "s-plain", rate_limits: { seven_day: { used_percentage: 33, resets_at: now + 86400 } } });
    const before = fs.existsSync(limits("default")) ? fs.readFileSync(limits("default"), "utf8") : "";
    try {
      // A process on the "other" login that inherited the variables of a session on the default one.
      let r = run(["statusline"], { input, env: { CLAMUX_NAME: "plain", CLAUDE_CONFIG_DIR: otherDir } });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(fs.readFileSync(limits("other"), "utf8").trim().split("\n").length, 1);
      assert.equal(fs.existsSync(limits("default")) ? fs.readFileSync(limits("default"), "utf8") : "", before);
      assert.ok(!fs.existsSync(path.join(home, "usage", "live", "plain.json")), "the session's live file is not its to write");
      // A session with no record and a config dir that is no account's: nothing is filed anywhere.
      r = run(["statusline"], { input, env: { CLAMUX_NAME: "ghost", CLAUDE_CONFIG_DIR: path.join(tmp, "elsewhere") } });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(fs.existsSync(limits("default")) ? fs.readFileSync(limits("default"), "utf8") : "", before);
      assert.ok(!fs.existsSync(limits("ghost")));
      // Inside a session on an account, the default login is still ~/.claude, not that account's directory.
      r = run(["account", "ls"], { env: { CLAUDE_CONFIG_DIR: otherDir } });
      assert.equal(r.status, 0, r.stderr);
      const def = r.stdout.split("\n").find((l) => l.startsWith("(default)"));
      assert.match(def, /\.claude\s*$/, r.stdout);
      // And the default login's conversations (~/.claude/projects) are counted there.
      r = run(["stats", "--json", "-A", "default"], { env: { CLAUDE_CONFIG_DIR: otherDir } });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).total.requests, 5);
    } finally {
      fs.rmSync(accounts, { force: true });
      fs.rmSync(path.join(home, "accounts"), { recursive: true, force: true });
      fs.rmSync(path.join(home, "saved", "plain.json"), { force: true });
      fs.rmSync(path.join(home, "usage", "live", "plain.json"), { force: true });
      fs.rmSync(path.join(home, "usage", "live", "ghost.json"), { force: true });
      fs.rmSync(limits("other"), { force: true });
    }
  });

  test("status line: outside clamux it prints nothing of its own", () => {
    const r = run(["statusline"], { input: "{}" });
    assert.equal(r.status, 0);
  });

  test("hook: warns when an unchanged file is read again, and forgets on a new conversation", () => {
    const f = path.join(tmp, "a.txt");
    fs.writeFileSync(f, "hello");
    const read = { hook_event_name: "PreToolUse", session_id: "h1", tool_name: "Read", tool_input: { file_path: f } };
    assert.equal(hook("rr", read), null);
    const again = hook("rr", read);
    assert.match(again.hookSpecificOutput.additionalContext, /has not changed/);
    // A changed file is a new read.
    fs.writeFileSync(f, "hello again");
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(f, t, t);
    assert.equal(hook("rr", read), null);
    hook("rr", { hook_event_name: "SessionStart", session_id: "h2", source: "clear" });
    assert.equal(hook("rr", read), null);
    // Turned off in the config.
    fs.writeFileSync(path.join(tmp, ".clamux/config.json"), JSON.stringify({ economy: { rereadWarn: false } }));
    assert.equal(hook("rr", read), null);
  });

  test("hook: cuts long Bash output when turned on and keeps the whole of it in a file", () => {
    const out = Array.from({ length: 2000 }, (_, i) => `line ${i} ${"y".repeat(20)}`).join("\n");
    const post = { hook_event_name: "PostToolUse", session_id: "h1", tool_name: "Bash", tool_response: { stdout: out, stderr: "", interrupted: false } };
    fs.writeFileSync(path.join(tmp, ".clamux/config.json"), JSON.stringify({}));
    assert.equal(hook("tb", post), null, "off by default");
    fs.writeFileSync(path.join(tmp, ".clamux/config.json"), JSON.stringify({ economy: { trimBash: true } }));
    const r = hook("tb", post);
    const cut = r.hookSpecificOutput.updatedToolOutput;
    assert.equal(cut.interrupted, false);
    assert.ok(cut.stdout.length < out.length / 5);
    assert.match(cut.stdout, /^line 0 /);
    assert.match(cut.stdout, /line 1999 /);
    const file = /Full output: (.+?) - grep/.exec(cut.stdout)[1];
    assert.equal(fs.readFileSync(file, "utf8"), out);
    const small = { ...post, tool_response: { stdout: "ok\n" } };
    assert.equal(hook("tb", small), null);
    fs.writeFileSync(path.join(tmp, ".clamux/config.json"), JSON.stringify({}));
  });

  test("hook: with automatic diagrams on, a turn that edited files is asked for one before it stops (once)", async () => {
    await cx.create("dg", { dir: tmp });
    await cx.waitForIdle("dg", { timeoutMs: 10000 });
    hook("dg", { hook_event_name: "UserPromptSubmit", session_id: "d1" });
    hook("dg", { hook_event_name: "PreToolUse", session_id: "d1", tool_name: "Edit" });
    assert.equal(hook("dg", { hook_event_name: "Stop", session_id: "d1" }), null, "off unless asked");
    assert.equal(run(["diagram", "auto", "on", "dg"]).status, 0);
    hook("dg", { hook_event_name: "UserPromptSubmit", session_id: "d1" });
    hook("dg", { hook_event_name: "PreToolUse", session_id: "d1", tool_name: "Write" });
    const stop = hook("dg", { hook_event_name: "Stop", session_id: "d1" });
    assert.equal(stop.decision, "block");
    assert.match(stop.reason, /docs\/diagrams/);
    assert.equal(hook("dg", { hook_event_name: "Stop", session_id: "d1", stop_hook_active: true }), null);
    // A turn that only read files is left alone.
    hook("dg", { hook_event_name: "UserPromptSubmit", session_id: "d1" });
    hook("dg", { hook_event_name: "PreToolUse", session_id: "d1", tool_name: "Read" });
    assert.equal(hook("dg", { hook_event_name: "Stop", session_id: "d1" }), null);
    assert.equal(run(["diagram", "auto", "off", "dg"]).status, 0);
    assert.notEqual(run(["diagram", "auto", "on", "nobody"]).status, 0);
    await cx.kill("dg");
  });

  test("hook: a turn that leaves background tasks running stays working until they report back", () => {
    const tr = path.join(tmp, "bg-transcript.jsonl");
    fs.writeFileSync(tr, JSON.stringify({ type: "user", message: { role: "user", content: "build it" } }) + "\n");
    const st = () => JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/status/bgx.json"), "utf8"));
    const ev = (e, extra = {}) => hook("bgx", { hook_event_name: e, session_id: "b1", transcript_path: tr, ...extra });
    const notify = (task, tu, status) => fs.appendFileSync(tr, JSON.stringify({ type: "user", origin: { kind: "task-notification" },
      message: { role: "user", content: `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${tu}</tool-use-id>\n<status>${status}</status>\n<summary>done</summary>\n</task-notification>` } }) + "\n");

    ev("SessionStart", { source: "startup" });
    ev("UserPromptSubmit");
    // A foreground call does not count.
    ev("PostToolUse", { tool_name: "Bash", tool_use_id: "tu0", tool_input: { command: "ls" }, tool_response: { stdout: "x" } });
    ev("PostToolUse", { tool_name: "Bash", tool_use_id: "tu1", tool_input: { command: "npm run build", run_in_background: true },
      tool_response: { stdout: "", backgroundTaskId: "bt1" } });
    ev("PostToolUse", { tool_name: "Agent", tool_use_id: "tu2", tool_input: { prompt: "x", run_in_background: true },
      tool_response: "Async agent launched with ID: ag2" });
    assert.equal(st().bg.length, 2);
    ev("Stop");
    assert.equal(st().state, "working", "the turn ended, the tasks did not");
    assert.equal(st().tool, "background (2)");

    // One reports back: the turn it starts ends with the other still running.
    notify("bt1", "tu1", "completed");
    ev("Stop");
    assert.equal(st().state, "working");
    assert.deepEqual(st().bg.map((t) => t.task), ["ag2"]);
    // A progress event is not the end.
    notify("ag2", "tu2", "running");
    ev("Stop");
    assert.equal(st().state, "working");
    notify("ag2", "tu2", "completed");
    ev("Stop");
    assert.equal(st().state, "idle");
    assert.equal(st().bg.length, 0);

    // An agent Claude Code sent to the background by itself (no run_in_background in its input) counts too.
    ev("UserPromptSubmit");
    ev("PostToolUse", { tool_name: "Agent", tool_use_id: "tu7", tool_input: { prompt: "audit" },
      tool_response: { status: "async_launched", agentId: "ag7", description: "audit" } });
    ev("PostToolUse", { tool_name: "Agent", tool_use_id: "tu8", tool_input: { prompt: "quick" }, tool_response: { status: "completed", content: [] } });
    ev("Stop");
    assert.equal(st().state, "working");
    assert.deepEqual(st().bg.map((t) => t.task), ["ag7"]);
    notify("ag7", "tu7", "completed");
    ev("Stop");
    assert.equal(st().state, "idle");

    // TaskStop ends a task even without a notification.
    ev("UserPromptSubmit");
    ev("PostToolUse", { tool_name: "PowerShell", tool_use_id: "tu3", tool_input: { command: "x", run_in_background: true },
      tool_response: { backgroundTaskId: "bt3" } });
    ev("PostToolUse", { tool_name: "TaskStop", tool_use_id: "tu4", tool_input: { task_id: "bt3" }, tool_response: {} });
    ev("Stop");
    assert.equal(st().state, "idle");

    // A new conversation forgets the tasks of the old one; so does a missing transcript.
    ev("UserPromptSubmit");
    ev("PostToolUse", { tool_name: "Bash", tool_use_id: "tu5", tool_input: { command: "x", run_in_background: true }, tool_response: { backgroundTaskId: "bt5" } });
    ev("SessionStart", { source: "clear" });
    assert.equal(st().bg.length, 0);
    ev("UserPromptSubmit");
    ev("PostToolUse", { tool_name: "Bash", tool_use_id: "tu6", tool_input: { command: "x", run_in_background: true }, tool_response: { backgroundTaskId: "bt6" } });
    hook("bgx", { hook_event_name: "Stop", session_id: "b1", transcript_path: path.join(tmp, "missing.jsonl") });
    assert.equal(st().state, "idle");
  });

  test("hook: scheduled jobs are tracked, survive /clear and reach the conversation a handoff starts", () => {
    const st = () => JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/status/jobx.json"), "utf8"));
    const ev = (e, extra = {}) => hook("jobx", { hook_event_name: e, session_id: "j1", ...extra });
    ev("SessionStart", { source: "startup" });
    ev("UserPromptSubmit");
    ev("PostToolUse", { tool_name: "CronCreate", tool_use_id: "c1", tool_input: { cron: "*/10 * * * *", prompt: "check the deploy", recurring: true },
      tool_response: "Scheduled recurring job 23142c27 (Every 10 minutes). Next run: Dec 11 10:43am. Session-only (not written to disk, dies when Claude exits)." });
    ev("PostToolUse", { tool_name: "CronCreate", tool_use_id: "c2", tool_input: { cron: "0 9 * * *", prompt: "x".repeat(500) },
      tool_response: { id: "aa11bb22" } });
    ev("PostToolUse", { tool_name: "ScheduleWakeup", tool_use_id: "w1", tool_input: { delaySeconds: 1200, prompt: "/loop babysit", reason: "r" } });
    ev("PostToolUse", { tool_name: "ScheduleWakeup", tool_use_id: "w2", tool_input: { delaySeconds: 1800, prompt: "/loop babysit", reason: "r" } });
    assert.deepEqual(st().jobs.map((j) => [j.kind, j.id]), [["cron", "23142c27"], ["cron", "aa11bb22"], ["wakeup", null]]);
    assert.equal(st().jobs[0].schedule, "*/10 * * * *");
    assert.equal(st().jobs[1].prompt.length, 200);
    assert.equal(st().jobs[2].due - st().jobs[2].at, 1800, "a new wakeup replaces the pending one");
    ev("PostToolUse", { tool_name: "CronDelete", tool_use_id: "d1", tool_input: { id: "aa11bb22" }, tool_response: "Cancelled" });
    ev("Stop");
    assert.equal(st().state, "idle", "a scheduled job does not keep the session working");
    assert.deepEqual(st().jobs.map((j) => j.id), ["23142c27", null]);

    // A handoff: /clear ends the conversation (SessionEnd "clear") and starts one; the jobs stay, and the new
    // conversation is told about them.
    const doc = path.join(tmp, ".clamux/handoff/jobx/1.md");
    fs.mkdirSync(path.dirname(doc), { recursive: true });
    fs.writeFileSync(doc, "## Goal\nwatch the deploy\n");
    fs.writeFileSync(path.join(tmp, ".clamux/handoff/jobx/pending.json"), JSON.stringify({ doc, gen: 2, from: "j1", at: Date.now() }));
    ev("SessionEnd", { reason: "clear" });
    const out = hook("jobx", { hook_event_name: "SessionStart", session_id: "j2", source: "clear" });
    const ctx = out.hookSpecificOutput.additionalContext;
    assert.match(ctx, /watch the deploy/);
    assert.match(ctx, /Scheduled jobs still running/);
    assert.match(ctx, /cron 23142c27 "\*\/10 \* \* \* \*" recurring: "check the deploy"/);
    assert.match(ctx, /\/loop wakeup at .*"\/loop babysit"/);
    assert.equal(st().jobs.length, 2);

    // ScheduleWakeup stop ends the loop; leaving Claude Code or a new process forgets everything.
    ev("PostToolUse", { tool_name: "ScheduleWakeup", tool_use_id: "w3", tool_input: { stop: true } });
    assert.deepEqual(st().jobs.map((j) => j.id), ["23142c27"]);
    ev("SessionEnd", { reason: "prompt_input_exit" });
    assert.equal(st().jobs.length, 0);
    ev("PostToolUse", { tool_name: "CronCreate", tool_use_id: "c3", tool_input: { cron: "* * * * *", prompt: "p" }, tool_response: "Scheduled recurring job 0f0f0f0f" });
    ev("SessionStart", { source: "startup" });
    assert.equal(st().jobs.length, 0);
    // Without jobs the context says nothing about them.
    fs.writeFileSync(path.join(tmp, ".clamux/handoff/jobx/pending.json"), JSON.stringify({ doc, gen: 3, from: "j2", at: Date.now() }));
    const out2 = hook("jobx", { hook_event_name: "SessionStart", session_id: "j3", source: "clear" });
    assert.doesNotMatch(out2.hookSpecificOutput.additionalContext, /Scheduled jobs/);
  });

  test("group effort and context profile reach the claude command line", async () => {
    fs.writeFileSync(path.join(tmp, ".claude.json"), JSON.stringify({ mcpServers: { alpha: { command: "alpha-mcp" }, beta: { command: "beta-mcp" } } }));
    const g = run(["group", "set", "lean", "--dir", tmp, "--effort", "low", "--mcp", "alpha", "--disable-plugin", "big@market", "--handoff-at", "90k"]);
    assert.equal(g.status, 0, g.stderr + g.stdout);
    const ls = run(["group", "ls"]).stdout;
    assert.match(ls, /lean/);
    await cx.create("lean1", { dir: tmp, group: "lean" });
    await cx.waitForIdle("lean1", { timeoutMs: 10000 });
    const screen = (await cx.screen("lean1")).replace(/\r?\n/g, "");
    assert.match(screen, /--effort low/);
    assert.match(screen, /--strict-mcp-config/);
    const mcpFile = path.join(tmp, ".clamux/run/settings/lean1.mcp.json");
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(mcpFile, "utf8")).mcpServers), ["alpha"]);
    const settings = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/run/settings/lean1.settings.json"), "utf8"));
    assert.deepEqual(settings.enabledPlugins, { "big@market": false });
    assert.equal(settings.statusLine.type, "command");
    assert.match(settings.statusLine.command, /statusline/);
    assert.ok(settings.hooks.Stop);
    // Bad values are refused.
    assert.notEqual(run(["group", "set", "lean", "--effort", "huge"]).status, 0);
    assert.notEqual(run(["group", "set", "lean", "--handoff-at", "5"]).status, 0);
    await cx.kill("lean1");
  });

  test("handoff: the session writes the document, /clear starts a new conversation that receives it", async () => {
    process.env.FAKE_BRACKETED = "1";
    process.env.FAKE_WORK_MS = "1500"; // long enough to catch the session working
    try {
      await cx.create("ho", { dir: tmp });
      await cx.waitForIdle("ho", { timeoutMs: 10000 });
      const r = await cx.handoff("ho", { model: "sonnet" });
      assert.equal(r.generation, 2); // the conversation the session started with is generation 1
      assert.match(r.document, /## Goal/);
      // The SessionStart hook of the new conversation answered with the document.
      const out = JSON.parse(fs.readFileSync(path.join(tmp, "clear-ho.json"), "utf8"));
      assert.match(out.systemMessage, /clamux handoff: this conversation continues 'ho'/);
      const ctx = out.hookSpecificOutput.additionalContext;
      assert.match(ctx, /\[clamux handoff\]/);
      assert.match(ctx, /finish the fake task/);
      assert.equal(fs.existsSync(path.join(tmp, ".clamux/handoff/ho/pending.json")), false);
      const hist = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/handoff/ho/history.json"), "utf8"));
      assert.equal(hist.length, 1);
      assert.equal(hist[0].sessionId, "fake-1");
      await sleep(500);
      assert.match(await cx.screen("ho"), /model set to sonnet/);
      // The new conversation is asked to say where it picks up, so the handoff is visible on screen.
      await cx.waitForIdle("ho", { timeoutMs: 10000 });
      assert.match((await cx.screen("ho")).replace(/\r?\n/g, ""), /answer: \[clamux handoff\] You continue from the handoff document/);
      // The saved record follows the new conversation, so a resume continues it.
      const saved = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/saved/ho.json"), "utf8"));
      assert.match(saved.sessionId, /^fake-clear-/);
      assert.equal(saved.generation, 2);
      // Not while it works.
      await cx.send("ho", "keep busy");
      for (let i = 0; i < 50 && cx.list().find((x) => x.name === "ho")?.state !== "working"; i++) await sleep(100);
      await assert.rejects(cx.handoff("ho"), /working|idle/);
      await cx.waitForIdle("ho", { timeoutMs: 10000 });
    } finally {
      delete process.env.FAKE_BRACKETED;
      process.env.FAKE_WORK_MS = "300";
    }
  });

  test("auto handoff: never while one is under way, nor for a conversation that only carries what a new one starts with", async () => {
    const mark = path.join(tmp, ".clamux/handoff/ho/running");
    assert.equal(fs.existsSync(mark), false, "a finished handoff leaves no mark");
    fs.writeFileSync(mark, "1");
    await assert.rejects(cx.handoff("ho"), /under way/);
    fs.rmSync(mark);

    const st = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/status/ho.json"), "utf8"));
    const tr = path.join(tmp, "ho-transcript.jsonl");
    const startsAt = (ctx) => fs.writeFileSync(tr, [
      { type: "user", message: { role: "user", content: "go" } },
      { type: "assistant", isSidechain: true, message: { usage: { input_tokens: 5 } } },
      { type: "assistant", message: { usage: { input_tokens: 4, cache_creation_input_tokens: ctx - 4, cache_read_input_tokens: 0 } } },
    ].map((o) => JSON.stringify(o)).join("\n") + "\n");
    hook("ho", { hook_event_name: "Stop", session_id: st.session_id, transcript_path: tr });
    fs.mkdirSync(path.join(tmp, ".clamux/usage/live"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".clamux/usage/live/ho.json"), JSON.stringify({
      t: Date.now(), name: "ho", account: "default", model: "sonnet-5-5", ctx: 70_000, ctxSize: 200_000, ctxPct: 35, cost: 0,
      sessionId: null, transcriptPath: tr, group: null,
    }));
    const cfgFile = path.join(tmp, ".clamux/config.json");
    const before = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, "utf8") : null;
    fs.writeFileSync(cfgFile, JSON.stringify({ handoff: { idle: true } }));
    try {
      // 70k in context, 62k of it there from the first reply: a new conversation would start about as large.
      startsAt(62_000);
      let r = run(["handoff", "ho", "--auto"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "", "nothing to gain: no handoff");
      // 70k after starting at 20k: worth it.
      startsAt(20_000);
      r = run(["handoff", "ho", "--auto"]);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /handoff done/);
      assert.equal(fs.existsSync(mark), false);
    } finally {
      if (before === null) fs.rmSync(cfgFile, { force: true });
      else fs.writeFileSync(cfgFile, before);
    }
  });

  test("profile: .mcp.json of the directory and its parents, the closest one winning", () => {
    const top = path.join(tmp, "mcp-top");
    const repo = path.join(top, "repos", "app");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(top, ".mcp.json"), JSON.stringify({ mcpServers: { shared: { command: "top" }, both: { command: "top" } } }));
    fs.writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { both: { command: "repo" } } }));
    const found = Object.fromEntries(U.mcpServers(path.join(tmp, "no-config"), repo).map((s) => [s.name, s]));
    assert.equal(found.shared?.scope, "project");
    assert.equal(found.both?.config.command, "repo");
  });

  test("diagram viewer: text diagrams, legend and decision without the Mermaid copy, scrolled both ways", () => {
    const wide = "┌" + "─".repeat(118) + "┐";
    const text = ["# Title", "", "## Diagram (text)", "", "```text", "FLOW", wide, ...Array.from({ length: 30 }, (_, i) => `row ${i}`), "```", "",
      "Legend: ━ new", "", "Decision: because", "", "## Diagram (Mermaid)", "", "```mermaid", "flowchart TD", "  A --> B", "```", "", "Decision: repeated"].join("\n");
    const flat = U.diagramContent(text).map((l) => l.map((s) => s.t).join(""));
    assert.ok(flat.includes("FLOW") && flat.includes("Legend: ━ new") && flat.includes("Decision: because"), flat.join("\n"));
    assert.ok(!flat.some((l) => /flowchart|Mermaid|repeated/.test(l)), flat.join("\n"));
    const v = U.diagramLines({ file: "x/d.md", text, cols: 80, rows: 20, top: 0, left: 0, index: 0, count: 2 });
    assert.equal(v.lines.length, 20);
    assert.ok(v.maxTop > 0 && v.maxLeft > 0);
    const str = (l) => l.map((s) => s.t).join("");
    assert.match(str(v.lines[0]), /d\.md \(1\/2\).*lines 1-18 of \d+ · cols 1-76 of 120/);
    assert.ok(v.lines.every((l) => [...str(l)].length === 80), "every row as wide as the box");
    const end = U.diagramLines({ file: "x/d.md", text, cols: 80, rows: 20, top: 999, left: 999, index: 0, count: 1 });
    assert.match(str(end.lines[0]), /cols 45-120 of 120/);
    const bottom = U.diagramLines({ file: "x/d.md", text, cols: 80, rows: 20, top: 999, left: 0, index: 0, count: 1 });
    assert.match(bottom.lines.map(str).join("\n"), /Decision: because/);
  });

  test("dashboard: Tab switches to metrics and economy without breaking the layout", async () => {
    const cols = 160, rows = 46;
    const term = new xterm.Terminal({ cols, rows, allowProposedApi: true });
    const p = pty.spawn(process.execPath, [cli], { cols, rows, cwd: tmp, env: { ...process.env, TERM: "xterm-256color" }, name: "xterm-256color" });
    p.onData((d) => term.write(d));
    const screen = () => {
      const b = term.buffer.active, out = [];
      for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? "");
      return out.slice(-rows);
    };
    const until = async (re, ms = 8000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (re.test(screen().join("\n"))) return; await sleep(100); }
      assert.fail(`screen never matched ${re}:\n${screen().join("\n")}`);
    };
    try {
      await until(/sessions/);
      p.write("\t");
      await until(/Cost per day/);
      let s = screen();
      assert.ok(s.every((l) => [...l].length <= cols), "a line wider than the terminal");
      assert.match(s.join("\n"), /Limits · default/);
      assert.match(s.join("\n"), /proj-a/);
      // Boxes are closed: every ╭ line has a matching ╰ further down at the same column.
      const opens = s.flatMap((l, i) => [...l].map((c, j) => (c === "╭" ? [i, j] : null)).filter(Boolean));
      for (const [i, j] of opens) assert.ok(s.slice(i + 1).some((l) => [...l][j] === "╰" || [...l][j] === "│"), `box at ${i}:${j}`);
      p.write("\x1b[C"); // → 7 days
      await until(/Last 7 days/);
      p.write("\t");
      await until(/Optimizations/);
      s = screen();
      assert.match(s.join("\n"), /Where the limit goes/);
      // Toggle the first optimization (handoff policy) and see it saved.
      p.write(" ");
      const cfg = () => { try { return JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/config.json"), "utf8")); } catch { return {}; } };
      for (let i = 0; i < 50 && cfg().handoff?.mode !== "auto"; i++) await sleep(100);
      assert.equal(cfg().handoff?.mode, "auto");
      await until(/▸ \[✓\] Handoff when a turn ends above 120k tokens\s+automatic/);
      p.write("\t");
      await until(/No sessions|nothing selected|ho/);
    } finally {
      // Quit with q and let it exit by itself (killing a ConPTY that is already closing throws in node-pty's agent).
      const exited = new Promise((r) => p.onExit(r));
      p.write("q");
      const ok = await Promise.race([exited.then(() => true), sleep(3000).then(() => false)]);
      if (!ok) p.kill();
      // On Windows node-pty keeps the ConPTY's pipes open after the program exits, which would keep this file
      // (and the suite) from ending (its conout worker); nothing is read from them any more.
      if (process.platform === "win32") {
        const ag = p._agent;
        ag?._conoutSocketWorker?._worker?.unref();
        ag?._inSocket?.unref();
        ag?._outSocket?.unref();
      }
      term.dispose();
    }
  });
});
