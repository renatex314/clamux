import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as pty from "node-pty";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Short path: unix socket paths are limited to ~100 chars.
const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "clx-") : "/tmp/clx-");
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);

// A `claude` and `agy` shim on PATH that run the fakes. (Windows runs .cmd shims, everything else a shell script.)
const fake = path.join(root, "test/fake-claude.mjs");
const fakeCodex = path.join(root, "test/fake-codex.mjs");
const fakeAgy = path.join(root, "test/fake-agy.mjs");
if (process.platform === "win32") {
  fs.writeFileSync(path.join(bin, "claude.cmd"), `@"${process.execPath}" "${fake}" %*\r\n`);
  fs.writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "${fakeCodex}" %*\r\n`);
  fs.writeFileSync(path.join(bin, "agy.cmd"), `@"${process.execPath}" "${fakeAgy}" %*\r\n`);
} else {
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${fakeCodex}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\nexec "${process.execPath}" "${fakeAgy}" "$@"\n`, { mode: 0o755 });
}

// Isolate everything the SDK touches: the data dir (HOME) and `claude`.
process.env.CODEX_HOME = path.join(tmp, "codex-home");
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CLAMUX_CLI = path.join(root, "dist/cli.js");
process.env.FAKE_WORK_MS = "1000";

const { Clamux, ClamuxError } = await import("../dist/index.js");

const code = async (p) => p.then(() => "no error", (e) => (e instanceof ClamuxError ? e.code : `other: ${e}`));
const throwsCode = (fn) => { try { fn(); return "no error"; } catch (e) { return e instanceof ClamuxError ? e.code : `other: ${e}`; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// On Windows node-pty keeps the ConPTY's conout worker and pipes open after the program exits, which keeps this file
// (and the suite) from ever ending. Nothing is read from them once it has exited, so let them go then.
const spawnPty = (...args) => {
  const p = pty.spawn(...args);
  if (process.platform === "win32") {
    p.onExit(() => {
      const ag = p._agent;
      ag?._conoutSocketWorker?._worker?.unref();
      ag?._inSocket?.unref();
      ag?._outSocket?.unref();
    });
  }
  return p;
};

describe("Clamux SDK", () => {
  const cx = new Clamux();

  after(async () => {
    for (const s of cx.list().filter((x) => x.live)) await cx.kill(s.name).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("create starts a live session that reports idle", async () => {
    const s = await cx.create("a", { dir: tmp });
    assert.equal(s.name, "a");
    assert.equal(s.live, true);
    assert.equal((await cx.waitForIdle("a", { timeoutMs: 8000 })).state, "idle");
    assert.ok(cx.list().some((x) => x.name === "a"));
    assert.match(await cx.screen("a"), /ready/);
  });

  test("generated hook command runs clamux's own CLI (not the caller's script)", () => {
    const settings = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/settings.json"), "utf8"));
    const command = settings.hooks.Stop[0].hooks[0].command;
    assert.ok(command.includes(path.join(root, "dist/cli.js").replace(/\\/g, "/")) || command.includes(path.join(root, "dist/cli.js")), command);
    // Run it exactly as Claude Code would: through a shell, payload on stdin, session name in env.
    const run = (event) => execFileSync(process.platform === "win32" ? "cmd.exe" : "sh", process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command], {
      input: JSON.stringify({ hook_event_name: event }),
      env: { ...process.env, CLAMUX_NAME: "a" },
    });
    run("UserPromptSubmit");
    assert.equal(cx.get("a").state, "working");
    run("Stop");
    assert.equal(cx.get("a").state, "idle");
  });

  test("validates names, directories and duplicates", async () => {
    assert.equal(await code(cx.create("bad name!")), "INVALID");
    assert.equal(await code(cx.create("x".repeat(33))), "INVALID");
    assert.equal(await code(cx.create("b", { dir: "/definitely/not/here" })), "INVALID");
    assert.equal(await code(cx.create("a")), "EXISTS");
  });

  test("ask sends a prompt, waits working -> idle, and returns the screen", async () => {
    const events = [];
    const ac = new AbortController();
    const watching = (async () => { for await (const e of cx.watch({ pollMs: 100, signal: ac.signal })) events.push(`${e.from}>${e.to}`); })();

    const r = await cx.ask("a", "hello world", { timeoutMs: 10000 });
    ac.abort();
    await watching;

    assert.equal(r.session.state, "idle");
    assert.match(r.screen, /answer: hello world/); // exact, with no waiting for a file refresh
    assert.equal(r.answer, "answer: hello world"); // the reply alone, from the transcript - not the "thinking out loud" before the tool call
    assert.equal(cx.lastAnswer("a"), "answer: hello world");
    assert.equal(r.transcriptPath, path.join(tmp, "fake.jsonl"));
    assert.ok(events.includes("idle>working"), `saw ${events}`);
    assert.ok(events.includes("working>idle"), `saw ${events}`);
  });

  test("press sends named keys and literal text", async () => {
    await cx.press("a", "typed", "Enter");
    await cx.waitFor("a", (s) => s.state === "working", { timeoutMs: 5000 });
    await cx.waitForIdle("a", { timeoutMs: 8000 });
    assert.match(await cx.screen("a"), /answer: typed/);
    await sleep(300); // and the cheap file-based peek catches up shortly after
    assert.match(cx.peek("a"), /answer: typed/);
  });

  test("send refuses a busy session unless forced; waitFor times out", async () => {
    await cx.send("a", "slow");
    await cx.waitFor("a", (s) => s.state === "working", { timeoutMs: 5000 });
    assert.equal(await code(cx.send("a", "again")), "BUSY");
    assert.equal(await code(cx.waitFor("a", () => false, { timeoutMs: 300, pollMs: 50 })), "TIMEOUT");
    await cx.waitForIdle("a", { timeoutMs: 8000 });
  });

  test("waitFor honours an abort signal", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    assert.equal(await code(cx.waitFor("a", () => false, { signal: ac.signal, pollMs: 50 })), "ABORTED");
  });

  test("attach shows the screen, forwards typing, and Ctrl-b d detaches without ending the session", async () => {
    const p = spawnPty(process.execPath, [path.join(root, "dist/cli.js"), "attach", "a"], {
      name: "xterm-256color", cols: 100, rows: 30, cwd: root, env: process.env,
    });
    let out = "";
    let exitCode = null;
    p.onData((d) => (out += d));
    p.onExit((e) => (exitCode = e.exitCode));
    const until = async (re, ms = 5000) => {
      for (let t = 0; t < ms && !re.test(out); t += 50) await sleep(50);
      assert.match(out, re);
    };

    await until(/answer: slow/); // the snapshot replays what was already on screen
    assert.ok(out.includes("\x1b[?1049h"), "enters the alternate screen");
    p.write("live\r");
    await until(/answer: live/); // typed through the client, answered by the session, streamed back
    p.write("\x02d"); // Ctrl-b d
    for (let t = 0; t < 3000 && exitCode === null; t += 50) await sleep(50);
    assert.equal(exitCode, 0);
    assert.ok(out.includes("\x1b[?1049l"), "leaves the alternate screen");
    assert.equal(cx.get("a").live, true);
  });

  test("attach restores Codex keyboard flags for Cmd+C alongside mouse selection", { skip: process.platform === "win32" }, async () => {
    process.env.FAKE_CODEX_KEYS = "1";
    try {
      await cx.create("copy", { dir: tmp, agent: "codex" });
    } finally {
      delete process.env.FAKE_CODEX_KEYS;
    }
    await cx.waitForIdle("copy", { timeoutMs: 8000 });
    for (const flags of [5, 7]) {
      const p = spawnPty(process.execPath, [process.env.CLAMUX_CLI, "attach", "copy"], {
        name: "xterm-256color", cols: 100, rows: 30, cwd: root, env: process.env,
      });
      let out = "", exitCode = null;
      p.onData(d => { out += d; });
      p.onExit(e => { exitCode = e.exitCode; });
      const until = async text => {
        for (let t = 0; t < 5000 && !out.includes(text); t += 50) await sleep(50);
        assert.ok(out.includes(text), JSON.stringify(out));
      };
      try {
        await until("select this text");
        await until("\x1b[?1003h");
        await until("\x1b[=" + flags + ";1u");
        p.write("\x1b[99;9u"); // Command+C from a terminal with enhanced keyboard reporting
        await until("\x1b[=2;2u");
        assert.match(out, /copy shortcut received/);
        p.write("\x02d");
        for (let t = 0; t < 3000 && exitCode === null; t += 50) await sleep(50);
        assert.equal(exitCode, 0);
        assert.ok(out.includes("\x1b[=0;1u\x1b[?1049l"));
      } finally {
        if (exitCode === null) p.kill();
      }
    }
    await cx.kill("copy");
    cx.forget("copy");
  });

  test("Ctrl-b d detaches whatever keyboard mode the app put the terminal in, and leaves the terminal clean", async () => {
    // What a terminal sends once Claude Code has turned on the kitty keyboard protocol, modifyOtherKeys and
    // mouse/focus reports. Each one detaches; they used to be ignored now and then.
    const cases = [
      ["kitty, with key releases, a mouse move and a focus event in between", ["\x1b[98;5u\x1b[98;5:3u\x1b[57442;1:3u\x1b[<35;10;5M\x1b[I", "d"]],
      ["kitty, Caps Lock on", ["\x1b[98;69u\x1b[100;65u"]],
      ["kitty, with alternate keys", ["\x1b[98::98;5u", "\x1b[100;1:1u"]],
      ["modifyOtherKeys", ["\x1b[27;5;98~d"]],
      ["a sequence split between two reads", ["\x1b[98;", "5ud"]],
      ["Caps Lock on, legacy keys", ["\x02D"]],
      // Windows Terminal in win32-input-mode: Ctrl down, B down (char 2), B up, Ctrl up, D down (char 100), D up
      ["win32-input-mode", ["\x1b[17;29;0;1;8;1_\x1b[66;48;2;1;8;1_\x1b[66;48;2;0;8;1_\x1b[17;29;0;0;0;1_", "\x1b[68;32;100;1;0;1_\x1b[68;32;100;0;0;1_"]],
    ];
    for (const [what, writes] of cases) {
      const p = spawnPty(process.execPath, [path.join(root, "dist/cli.js"), "attach", "a"], {
        name: "xterm-256color", cols: 100, rows: 30, cwd: root, env: process.env,
      });
      let out = "";
      let exitCode = null;
      p.onData((d) => (out += d));
      p.onExit((e) => (exitCode = e.exitCode));
      for (let t = 0; t < 5000 && !/answer:/.test(out); t += 50) await sleep(50);
      for (const w of writes) { p.write(w); await sleep(30); }
      for (let t = 0; t < 3000 && exitCode === null; t += 50) await sleep(50);
      if (exitCode === null) p.kill();
      assert.equal(exitCode, 0, what);
      assert.ok(out.includes("\x1b[=0;1u") && out.includes("\x1b[?1003l"), "turns the app's keyboard and mouse modes off");
    }
    assert.equal(cx.get("a").live, true);
  });

  test("attach relays output byte for byte: a bare newline does not go back to column 0", { skip: process.platform === "win32" }, async () => {
    const { Terminal } = (await import("@xterm/headless")).default;
    process.env.FAKE_BARE_LF = "1";
    try {
      await cx.create("lf", { dir: tmp });
    } finally {
      delete process.env.FAKE_BARE_LF;
    }
    await cx.waitForIdle("lf", { timeoutMs: 8000 });
    const term = new Terminal({ cols: 100, rows: 30, allowProposedApi: true });
    const p = spawnPty(process.execPath, [path.join(root, "dist/cli.js"), "attach", "lf"], {
      name: "xterm-256color", cols: 100, rows: 30, cwd: root, env: process.env,
    });
    let out = "";
    let exitCode = null;
    p.onData((d) => { out += d; term.write(d); });
    p.onExit((e) => (exitCode = e.exitCode));
    const lines = () => {
      const b = term.buffer.active;
      return Array.from({ length: 30 }, (_, i) => b.getLine(b.baseY + i)?.translateToString(true) ?? "");
    };
    try {
      for (let t = 0; t < 5000 && !/ready/.test(out); t += 50) await sleep(50);
      p.write("draw\r");
      for (let t = 0; t < 5000 && !lines().some((l) => l.includes("XYZ")); t += 50) await sleep(50);
      await sleep(200);
      assert.ok(lines().includes("   XYZ"), `XYZ under ABC, at column 3:\n${lines().join("\n")}`);
    } finally {
      p.write("\x02d");
      for (let t = 0; t < 3000 && exitCode === null; t += 50) await sleep(50);
      if (exitCode === null) p.kill();
      await cx.kill("lf"); cx.forget("lf");
    }
  });

  test("attach does not pass Windows' win32-input-mode request on to the terminal", async () => {
    process.env.FAKE_WIN32_INPUT = "1";
    try {
      await cx.create("w32", { dir: tmp });
    } finally {
      delete process.env.FAKE_WIN32_INPUT;
    }
    await cx.waitForIdle("w32", { timeoutMs: 8000 });
    const p = spawnPty(process.execPath, [path.join(root, "dist/cli.js"), "attach", "w32"], {
      name: "xterm-256color", cols: 100, rows: 30, cwd: root, env: process.env,
    });
    let out = "";
    let exitCode = null;
    p.onData((d) => (out += d));
    p.onExit((e) => (exitCode = e.exitCode));
    for (let t = 0; t < 5000 && !/ready/.test(out); t += 50) await sleep(50);
    p.write("renderer switch\r");
    for (let t = 0; t < 5000 && !/answer: renderer switch/.test(out); t += 50) await sleep(50);
    assert.match(out, /answer: renderer switch/);
    assert.ok(!out.includes("\x1b[?9001h"), "the request was dropped");
    assert.ok(!out.includes("\x1b[?90") || !/\x1b\[\?90(?!01l)/.test(out), "not even half of it");
    p.write("\x02d");
    for (let t = 0; t < 3000 && exitCode === null; t += 50) await sleep(50);
    if (exitCode === null) p.kill();
    assert.equal(exitCode, 0);
    await cx.kill("w32"); cx.forget("w32");
  });

  test("kill stops the session; operations report NOT_FOUND; the session stays saved and resumable", async () => {
    await cx.kill("a");
    assert.equal(throwsCode(() => cx.peek("a")), "NOT_FOUND");
    assert.equal(await code(cx.kill("a")), "NOT_FOUND");
    assert.equal(await code(cx.send("a", "x")), "NOT_FOUND");
    assert.deepEqual(cx.clean(), []); // saved sessions are not stale
    const s = cx.get("a");
    assert.equal(s.live, false);
    assert.equal(s.resumable, true);
    assert.equal(s.sessionId, "fake-1");
    assert.equal(await code(cx.create("a", { dir: tmp })), "EXISTS"); // would overwrite the saved conversation
  });

  test("resume restarts a killed session with --resume <conversation id>", async () => {
    const r = await cx.resume("a");
    assert.equal(r.resumed, true);
    assert.equal(r.session.live, true);
    await cx.waitForIdle("a", { timeoutMs: 8000 });
    assert.match(await cx.screen("a"), /ready args=--settings \S+ --resume fake-1/);
    assert.equal(await code(cx.resume("a")), "EXISTS");
  });

  test("a session lost without kill (reboot, crash) shows as dead and can be resumed", async () => {
    const info = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/run/a.json"), "utf8"));
    process.kill(info.pid, "SIGKILL"); // the host dies; its claude child loses the pty and exits
    for (let i = 0; i < 100 && cx.get("a").live; i++) await sleep(50);
    const s = cx.get("a");
    assert.equal(s.live, false);
    assert.equal(s.state, "dead");
    assert.equal(s.resumable, true);
    assert.equal((await cx.resume("a")).resumed, true);
    await cx.waitForIdle("a", { timeoutMs: 8000 });
  });

  test("a session that never started a conversation resumes fresh; forget deletes it", async () => {
    process.env.FAKE_NO_TRANSCRIPT = "1";
    fs.rmSync(path.join(tmp, "fake.jsonl"), { force: true });
    try {
      await cx.create("d", { dir: tmp });
    } finally {
      delete process.env.FAKE_NO_TRANSCRIPT;
    }
    await cx.waitForIdle("d", { timeoutMs: 8000 });
    await cx.kill("d");
    const r = await cx.resume("d");
    assert.equal(r.resumed, false);
    await cx.waitForIdle("d", { timeoutMs: 8000 });
    assert.doesNotMatch(await cx.screen("d"), /--resume/);

    assert.throws(() => cx.forget("d"), (e) => e.code === "BUSY"); // running sessions are killed first
    await cx.kill("d");
    cx.forget("d");
    assert.equal(cx.get("d"), undefined);
    assert.throws(() => cx.forget("d"), (e) => e.code === "NOT_FOUND");
  });

  test("a session whose `claude` cannot start fails with HOST_FAILED and leaves nothing behind", async () => {
    const saved = process.env.PATH;
    process.env.PATH = path.dirname(process.execPath); // node only: no `claude` anywhere
    try {
      assert.equal(await code(cx.create("broken", { dir: tmp })), "HOST_FAILED");
    } finally {
      process.env.PATH = saved;
    }
    assert.equal(cx.get("broken"), undefined);
  });

  test("a missing `claude` fails with HOST_FAILED even when the host notices the exit late (the old race, forced)", async () => {
    const saved = { PATH: process.env.PATH, delay: process.env.CLAMUX_TEST_EXIT_DELAY_MS };
    process.env.PATH = path.dirname(process.execPath);
    process.env.CLAMUX_TEST_EXIT_DELAY_MS = "1500"; // the host would register the session before seeing the exit
    try {
      const err = await cx.create("broken2", { dir: tmp }).then(() => null, (e) => e);
      assert.equal(err?.code, "HOST_FAILED");
      assert.match(err.message, /'claude' was not found on PATH/);
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.delay === undefined) delete process.env.CLAMUX_TEST_EXIT_DELAY_MS;
      else process.env.CLAMUX_TEST_EXIT_DELAY_MS = saved.delay;
    }
    assert.equal(cx.get("broken2"), undefined);
  });

  // powershell.exe is started without a shell, so a .cmd stand-in would not be found on Windows.
  test("a session created with notify sends a desktop notification from its host when it finishes", {
    skip: process.platform === "win32" && "needs a stand-in powershell.exe",
  }, async () => {
    // Stand-ins for the notifier; the title and message also reach it in its environment.
    const log = path.join(tmp, "notified.log");
    for (const n of ["osascript", "notify-send"]) {
      fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho "$CLAMUX_TITLE $CLAMUX_MSG" >> "${log}"\n`, { mode: 0o755 });
    }
    try {
      await cx.create("n", { dir: tmp, notify: true });
      await cx.waitForIdle("n", { timeoutMs: 8000 });
      await cx.ask("n", "ping", { timeoutMs: 10000 });
      for (let i = 0; i < 40 && !fs.existsSync(log); i++) await sleep(100);
      assert.match(fs.readFileSync(log, "utf8"), /clamux: n Finished - waiting for your next prompt/);
    } finally {
      for (const n of ["osascript", "notify-send"]) fs.rmSync(path.join(bin, n), { force: true });
      await cx.kill("n").catch(() => {});
      cx.forget("n");
    }
  });

  test("create with sessionId continues a Claude conversation, in the directory it ran in", async () => {
    process.env.CLAUDE_CONFIG_DIR = path.join(tmp, ".claude");
    const id = "0b5e3f1c-7a2d-4c8e-9f10-2a3b4c5d6e7f";
    const project = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "proj-")));
    const transcripts = path.join(tmp, ".claude/projects", project.replace(/[\\/:.]/g, "-"));
    fs.mkdirSync(transcripts, { recursive: true });
    fs.writeFileSync(path.join(transcripts, `${id}.jsonl`), `${JSON.stringify({ type: "user", cwd: project, sessionId: id })}\n`);

    assert.equal(await code(cx.create("u", { sessionId: "not-a-uuid" })), "INVALID");
    assert.equal(await code(cx.create("u", { sessionId: "11111111-2222-3333-4444-555555555555" })), "NOT_FOUND");
    assert.equal(await code(cx.create("u", { sessionId: id, dir: tmp })), "INVALID"); // claude --resume needs its own dir
    assert.equal(cx.get("u"), undefined);

    const s = await cx.create("u", { sessionId: id });
    assert.equal(s.cwd, project);
    await cx.waitForIdle("u", { timeoutMs: 8000 });
    assert.match(await cx.screen("u"), new RegExp(`ready args=--settings \\S+ --resume ${id}`));
    await cx.kill("u");
    cx.forget("u");
  });

  test("a long multi-line prompt arrives whole, as a bracketed paste, when the app supports it", async () => {
    process.env.FAKE_BRACKETED = "1";
    try {
      await cx.create("p", { dir: tmp });
    } finally {
      delete process.env.FAKE_BRACKETED;
    }
    await cx.waitForIdle("p", { timeoutMs: 8000 });
    const section = (i) => `## Seção ${i} (obrigatório)\n\n- item com \`código\` e # e ! no meio\n- ação: não 🚀\n`;
    const prompt = `# Objetivo\n\n${Array.from({ length: 60 }, (_, i) => section(i)).join("\n")}\n## Testes (obrigatório)\nfim`;
    assert.ok(prompt.length > 4000);
    const r = await cx.ask("p", prompt, { timeoutMs: 15000 });
    assert.equal(r.answer, `answer: ${prompt}`);
    await cx.kill("p");
    cx.forget("p");
  });

  test("the skip-permissions setting starts Claude sessions with --dangerously-skip-permissions", async () => {
    const config = path.join(tmp, ".clamux/config.json");
    execFileSync(process.execPath, [path.join(root, "dist/cli.js"), "config", "skip-permissions", "on"], { env: process.env });
    try {
      await cx.create("k", { dir: tmp, args: ["--model", "opus"] });
      await cx.waitForIdle("k", { timeoutMs: 8000 });
      assert.match(await cx.screen("k"), /ready args=--settings \S+ --dangerously-skip-permissions --model opus/);
      await cx.kill("k");
    } finally {
      fs.rmSync(config, { force: true });
    }
    await cx.resume("k"); // off again: a resumed session drops it
    await cx.waitForIdle("k", { timeoutMs: 8000 });
    assert.doesNotMatch(await cx.screen("k"), /dangerously/);
    await cx.kill("k");
    cx.forget("k");
  });

  for (const agent of ["codex", "agy"]) {
    test(`skip-permissions follows the current setting on ${agent} launch and resume`, async () => {
      const name = "skip-" + agent;
      const flag = agent === "codex" ? "--ask-for-approval never" : "--dangerously-skip-permissions";
      const config = value => execFileSync(process.execPath, [process.env.CLAMUX_CLI, "config", "skip-permissions", value]);
      const wait = { timeoutMs: 8000 };
      try {
        config("on");
        await cx.create(name, { agent, dir: tmp, args: ["--model", "example"] });
        await cx.waitForIdle(name, wait);
        assert.ok((await cx.screen(name)).includes(flag + " --model example"));
        const { session } = await cx.ask(name, "hello", wait);
        await cx.kill(name);
        assert.equal((await cx.resume(name)).resumed, true);
        await cx.waitForIdle(name, wait);
        const screen = await cx.screen(name);
        assert.ok(screen.includes(session.sessionId));
        assert.equal(screen.split(flag).length, 2);
        await cx.kill(name);
        config("off");
        await cx.resume(name);
        await cx.waitForIdle(name, wait);
        assert.ok(!(await cx.screen(name)).includes(flag));
        await cx.kill(name);
        cx.forget(name);

        config("on");
        const args = agent === "codex" ? ["-a", "on-request"] : [flag];
        await cx.create(name, { agent, dir: tmp, args });
        await cx.waitForIdle(name, wait);
        assert.ok((await cx.screen(name)).includes("args=" + args.join(" ")));
        await cx.kill(name);
        cx.forget(name);
      } finally {
        config("off");
      }
    });
  }

  test("accounts run Claude Code with their own config directory, sharing the default one's settings", async () => {
    const def = process.env.CLAUDE_CONFIG_DIR || path.join(tmp, ".claude");
    process.env.CLAUDE_CONFIG_DIR = def;
    fs.mkdirSync(path.join(def, "skills"), { recursive: true });
    fs.writeFileSync(path.join(def, "settings.json"), "{}");
    fs.writeFileSync(path.join(def, ".claude.json"), JSON.stringify({ mcpServers: { x: { command: "x" } }, oauthAccount: { emailAddress: "me@home" } }));

    assert.equal(throwsCode(() => cx.addAccount("bad name!")), "INVALID");
    assert.equal(throwsCode(() => cx.addAccount("dflt", { dir: def })), "INVALID"); // that is the default account
    const a = cx.addAccount("work");
    assert.equal(a.dir, path.join(tmp, ".clamux/accounts/work"));
    assert.equal(a.email, null);
    assert.equal(fs.realpathSync(path.join(a.dir, "settings.json")), fs.realpathSync(path.join(def, "settings.json")));
    assert.ok(fs.statSync(path.join(a.dir, "skills")).isDirectory());
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a.dir, ".claude.json"), "utf8")), { mcpServers: { x: { command: "x" } } });
    assert.equal(throwsCode(() => cx.addAccount("work")), "EXISTS");

    assert.equal(await code(cx.create("w0", { dir: tmp, account: "nope" })), "NOT_FOUND");
    assert.equal(await code(cx.create("w0", { dir: tmp, account: "work", agent: "agy" })), "INVALID");
    const s = await cx.create("w1", { dir: tmp, account: "work" });
    assert.equal(s.account, "work");
    await cx.waitForIdle("w1", { timeoutMs: 8000 });
    assert.match(await cx.screen("w1"), new RegExp(`config=${a.dir.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));

    // A group can pick the account; "" picks the default login over the group's.
    cx.setGroup("wg", { account: "work" });
    assert.equal((await cx.create("w2", { dir: tmp, group: "wg" })).account, "work");
    assert.equal((await cx.create("w3", { dir: tmp, group: "wg", account: "" })).account, null);
    await cx.waitForIdle("w3", { timeoutMs: 8000 });
    assert.match(await cx.screen("w3"), new RegExp(`config=${def.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));

    fs.writeFileSync(path.join(a.dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "me@work" } }));
    assert.deepEqual(cx.accounts(), [{ name: "work", dir: a.dir, email: "me@work", sessions: ["w1", "w2"] }]);

    // Resuming keeps the account.
    await cx.kill("w1");
    await cx.resume("w1");
    await cx.waitForIdle("w1", { timeoutMs: 8000 });
    assert.match(await cx.screen("w1"), /config=\S+accounts\/work/);

    assert.equal(throwsCode(() => cx.removeAccount("work")), "BUSY");
    for (const n of ["w1", "w2", "w3"]) { await cx.kill(n); cx.forget(n); }
    cx.removeAccount("work");
    assert.deepEqual(cx.accounts(), []);
    assert.ok(fs.existsSync(a.dir)); // the login and conversations stay on disk
    assert.equal(cx.groups().find((g) => g.name === "wg").account, undefined);
    cx.removeGroup("wg");
  });

  test("a finished turn is unread until it is looked at; ask leaves it read", async () => {
    await cx.create("u1", { dir: tmp });
    await cx.waitForIdle("u1", { timeoutMs: 8000 });
    assert.equal(cx.get("u1").unread, false); // starting up is not news
    await cx.send("u1", "hello");
    await cx.waitFor("u1", (s) => s.unread, { timeoutMs: 8000 });
    assert.equal(cx.get("u1").state, "idle");
    cx.markRead("u1");
    assert.equal(cx.get("u1").unread, false);
    await cx.send("u1", "again");
    await cx.waitFor("u1", (s) => s.state === "working", { timeoutMs: 8000 });
    assert.equal(cx.get("u1").unread, false);
    await cx.waitFor("u1", (s) => s.unread, { timeoutMs: 8000 });
    const r = await cx.ask("u1", "and once more", { timeoutMs: 8000 });
    assert.equal(r.answer, "answer: and once more");
    assert.equal(cx.get("u1").unread, false); // the caller got the reply
    await cx.kill("u1"); cx.forget("u1");
  });

  test("a session waiting on another one (ask / waitFor) shows as working until the reply arrives", async () => {
    await cx.create("da", { dir: tmp });
    await cx.create("db", { dir: tmp });
    await cx.waitForIdle("da", { timeoutMs: 8000 });
    await cx.waitForIdle("db", { timeoutMs: 8000 });
    assert.equal(cx.get("da").state, "idle");

    // Act as the agent running inside 'da' (its MCP server and shell commands inherit CLAMUX_NAME).
    process.env.CLAMUX_NAME = "da";
    const asking = cx.ask("db", "a slow job", { timeoutMs: 8000 });
    delete process.env.CLAMUX_NAME;
    await cx.waitFor("db", (s) => s.state === "working", { timeoutMs: 8000 });
    const da = cx.get("da");
    assert.equal(da.state, "working");
    assert.deepEqual(da.waitingOn, ["db"]);
    assert.match(da.detail, /waiting on db/);
    assert.equal((await asking).answer, "answer: a slow job");
    assert.equal(cx.get("da").state, "idle");
    assert.deepEqual(cx.get("da").waitingOn, []);

    // A record left by a caller that is gone, or pointing at a stopped session, is ignored.
    const dir = path.join(tmp, ".clamux/delegations");
    fs.writeFileSync(path.join(dir, "orphan.json"), JSON.stringify({ from: "da", to: "db", pid: 2 ** 22 + 12345, startedAt: Date.now(), until: null }));
    assert.equal(cx.get("da").state, "idle");
    assert.equal(fs.existsSync(path.join(dir, "orphan.json")), false);
    fs.writeFileSync(path.join(dir, "gone.json"), JSON.stringify({ from: "da", to: "nobody", pid: process.pid, startedAt: Date.now(), until: null }));
    assert.equal(cx.get("da").state, "idle");
    fs.rmSync(path.join(dir, "gone.json"));
    for (const n of ["da", "db"]) { await cx.kill(n); cx.forget(n); }
  });

  test("the dashboard remembers folded groups across restarts", { skip: process.platform === "win32" }, async () => {
    cx.setGroup("f1", { dir: tmp });
    cx.setGroup("f2", { dir: tmp });
    const ui = path.join(tmp, ".clamux/ui.json");
    const dashboard = async (keys) => {
      const p = spawnPty(process.execPath, [path.join(root, "dist/cli.js")], { cols: 120, rows: 30, cwd: tmp, env: process.env });
      let out = "";
      p.onData((d) => { out += d; });
      const until = async (re) => {
        for (let i = 0; i < 100 && !re.test(out); i++) await sleep(50);
        assert.match(out, re);
      };
      let exited = false;
      const exit = new Promise((r) => p.onExit(() => { exited = true; r(); }));
      try {
        await until(/f2/);
        for (const k of keys) { p.write(k.key); await until(k.then); }
        p.write("q");
        await exit;
        return out;
      } finally {
        // A failed step must not leave the dashboard running: it would keep this file (and the suite) from ending.
        if (!exited) p.kill();
      }
    };
    await dashboard([{ key: "\r", then: /▸ f1/ }]); // the first line is group f1: Enter folds it
    assert.deepEqual(JSON.parse(fs.readFileSync(ui, "utf8")).folded, ["f1"]);
    const again = await dashboard([]);
    assert.match(again, /▸ f1/);
    assert.match(again, /▾ f2/);
    cx.removeGroup("f1"); // leaves nothing behind
    assert.deepEqual(JSON.parse(fs.readFileSync(ui, "utf8")).folded, []);
    cx.removeGroup("f2");
  });

  test("rename: a running session keeps running under the new name, and its hooks follow it", async () => {
    await cx.create("r1", { dir: tmp });
    await cx.waitForIdle("r1", { timeoutMs: 8000 });
    await cx.create("r9", { dir: tmp });
    assert.equal(await code(cx.rename("r1", "r9")), "EXISTS");
    assert.equal(await code(cx.rename("r1", "bad name")), "INVALID");
    assert.equal(await code(cx.rename("nope", "r5")), "NOT_FOUND");

    const s = await cx.rename("r1", "r2");
    assert.equal(s.name, "r2");
    assert.equal(s.live, true);
    assert.equal(cx.get("r1"), undefined);
    assert.match(await cx.screen("r2"), /ready/);
    // The agent still runs with CLAMUX_NAME=r1; its hooks must report to r2.
    const r = await cx.ask("r2", "after rename", { timeoutMs: 8000 });
    assert.equal(r.answer, "answer: after rename");
    assert.equal(cx.get("r1"), undefined);
    assert.equal(fs.existsSync(path.join(tmp, ".clamux/status/r1.json")), false);

    // The old name is free again, even while r2 runs.
    await cx.create("r1", { dir: tmp });
    await cx.waitForIdle("r1", { timeoutMs: 8000 });
    assert.equal((await cx.ask("r2", "still me", { timeoutMs: 8000 })).answer, "answer: still me");

    // A stopped session is renamed too, and resumes under its new name.
    await cx.kill("r2");
    await cx.rename("r2", "r3");
    assert.equal(cx.get("r3").resumable, true);
    assert.equal((await cx.resume("r3")).resumed, true);
    for (const n of ["r1", "r3", "r9"]) { await cx.kill(n); cx.forget(n); }
  });

  test("a session created from inside another one runs under the caller's account unless told otherwise", async () => {
    cx.addAccount("inh");
    await cx.create("ia", { dir: tmp, account: "inh" });
    process.env.CLAMUX_NAME = "ia"; // as the agent in 'ia' (or a script it runs) would be
    try {
      assert.equal((await cx.create("ib", { dir: tmp })).account, "inh");
      assert.equal((await cx.create("ic", { dir: tmp, account: "" })).account, null); // "" = the default login
      cx.setGroup("gacct", { dir: tmp });
      assert.equal((await cx.create("id", { group: "gacct" })).account, "inh");
    } finally {
      delete process.env.CLAMUX_NAME;
    }
    assert.equal((await cx.create("ie", { dir: tmp })).account, null); // outside a session: the default
    await cx.waitForIdle("ib", { timeoutMs: 8000 });
    assert.match(await cx.screen("ib"), new RegExp(`config=.*accounts[\\\\/]inh`));
    for (const n of ["ia", "ib", "ic", "id", "ie"]) { await cx.kill(n); cx.forget(n); }
    cx.removeGroup("gacct");
    cx.removeAccount("inh");
  });

  test("the dashboard pastes a dropped file into the selected session, and into it in key passthrough", { skip: process.platform === "win32" }, async () => {
    process.env.FAKE_BRACKETED = "1";
    try {
      await cx.create("0p", { dir: tmp }); // sorts first, so the dashboard selects it
    } finally {
      delete process.env.FAKE_BRACKETED;
    }
    await cx.waitForIdle("0p", { timeoutMs: 8000 });
    const p = spawnPty(process.execPath, [path.join(root, "dist/cli.js")], { cols: 120, rows: 30, cwd: tmp, env: process.env });
    let out = "";
    let exited = false;
    p.onData((d) => { out += d; });
    p.onExit(() => { exited = true; });
    try {
    for (let t = 0; t < 5000 && !/0p/.test(out); t += 50) await sleep(50);
    await sleep(300);
    const dropped = "/Users/me/Pictures/screen shot.png";
    p.write(`\x1b[200~${dropped}\x1b[201~`); // what a terminal sends for a dropped file
    for (let t = 0; t < 5000 && !(await cx.screen("0p")).includes(`[pasted ${dropped.length} chars]`); t += 100) await sleep(100);
    assert.match(await cx.screen("0p"), new RegExp(`\\[pasted ${dropped.length} chars\\]`));
    for (let t = 0; t < 3000 && !/pasted into '0p'/.test(out); t += 50) await sleep(50);
    assert.match(out, /pasted into '0p'/);
    assert.equal(cx.get("0p").state, "idle"); // pasted, not submitted

    p.write("i"); // key passthrough: a paste goes in whole, as a paste
    await sleep(500);
    p.write("\x1b[200~line one\nline two\x1b[201~");
    // Not submitted in between, so the fake app counts both pastes together.
    const both = `[pasted ${dropped.length + 17} chars]`;
    for (let t = 0; t < 5000 && !(await cx.screen("0p")).includes(both); t += 100) await sleep(100);
    assert.ok((await cx.screen("0p")).includes(both));
    assert.equal(cx.get("0p").state, "idle");
    p.write("\x02d");
    await sleep(300);
    p.write("q");
    for (let t = 0; t < 3000 && !exited; t += 50) await sleep(50);
    assert.equal(exited, true);
    } finally {
      if (!exited) p.kill();
      await cx.kill("0p").catch(() => {}); cx.forget("0p");
    }
  });

  test("clone forks a session's conversation into a new one, inheriting its settings", async () => {
    cx.setGroup("cg", { dir: tmp });
    cx.addAccount("cacct");
    await cx.create("co", { group: "cg", account: "cacct", claudeArgs: ["--model", "opus"] });
    await cx.waitForIdle("co", { timeoutMs: 8000 });
    assert.equal(await code(cx.clone("co")), "no error"); // never prompted, so...
    assert.equal(cx.get("co-clone").live, true);
    await cx.kill("co-clone"); cx.forget("co-clone");

    await cx.ask("co", "remember this", { timeoutMs: 8000 });
    const before = cx.get("co").state;
    const { session, forked } = await cx.clone("co");
    assert.equal(forked, true);
    assert.equal(session.name, "co-clone");
    assert.equal(cx.get("co").state, before); // the source is left alone
    await cx.waitForIdle("co-clone", { timeoutMs: 8000 });
    assert.match(await cx.screen("co-clone"), /ready args=--settings \S+ --model opus --resume fake-1 --fork-session/);
    const c = cx.get("co-clone");
    assert.equal(c.group, "cg");
    assert.equal(c.account, "cacct");
    assert.equal(c.cwd, cx.get("co").cwd);
    const saved = (n) => JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/saved", `${n}.json`), "utf8"));
    assert.match(saved("co-clone").sessionId, /^fake-fork-/); // its own conversation from the start
    assert.equal(saved("co").sessionId, "fake-1");

    // Numbered default names, overrides, and errors.
    const second = await cx.clone("co", undefined, { group: null, account: "" });
    assert.equal(second.session.name, "co-clone-2");
    assert.equal(second.session.group, null);
    assert.equal(second.session.account, null);
    assert.equal(await code(cx.clone("co", "co-clone")), "EXISTS");
    assert.equal(await code(cx.clone("nope")), "NOT_FOUND");
    assert.equal(await code(cx.clone("co", "x", { group: "nope" })), "NOT_FOUND");
    await cx.kill("co"); // a stopped source can be cloned too
    assert.equal((await cx.clone("co", "co-from-stopped")).forked, true);
    for (const n of ["co", "co-clone", "co-clone-2", "co-from-stopped"]) { await cx.kill(n).catch(() => {}); cx.forget(n); }
    cx.removeGroup("cg");
    cx.removeAccount("cacct");
  });

  test("the dashboard list stays one line per session, scrolled to the selection, with many old sessions", { skip: process.platform === "win32" }, async () => {
    const { Terminal } = (await import("@xterm/headless")).default;
    const now = Date.now() / 1000;
    const names = Array.from({ length: 40 }, (_, i) => `old${String(i).padStart(2, "0")}`);
    for (const [i, n] of names.entries()) {
      fs.writeFileSync(path.join(tmp, ".clamux/saved", `${n}.json`), JSON.stringify({ cwd: tmp, agent: "claude", claudeArgs: [], notify: false, sessionId: null, transcriptPath: null, savedAt: 0 }));
      fs.writeFileSync(path.join(tmp, ".clamux/status", `${n}.json`), JSON.stringify({ state: "ended", since: now - i * 40 * 86400 / 3, updated: now }));
    }
    try {
      const term = new Terminal({ cols: 90, rows: 20, allowProposedApi: true });
      const p = spawnPty(process.execPath, [path.join(root, "dist/cli.js")], { cols: 90, rows: 20, cwd: tmp, env: process.env });
      p.onData((d) => term.write(d));
      await sleep(1500);
      for (let i = 0; i < 30; i++) { p.write("\x1b[B"); await sleep(30); }
      await sleep(800);
      const b = term.buffer.active;
      const lines = Array.from({ length: 20 }, (_, i) => b.getLine(b.baseY + i)?.translateToString(true) ?? "");
      p.write("q");
      await sleep(300);
      p.kill();
      // 20 rows: header, top border, 14 list lines, bottom border, help, message.
      const list = lines.slice(2, 16).map((l) => `${l.split("││")[0]}│`);
      for (const l of list) assert.match(l, /^│ [ ▸]● \S+ +\S+ +\S+ +│$/, `one session per line:\n${lines.join("\n")}`);
      assert.equal(list.filter((l) => l.includes("▸●")).length, 1, `the selection is in view:\n${lines.join("\n")}`);
      assert.match(lines[16], /^╰/);
      assert.match(lines[15], /old\d\d/); // scrolled: not the first sessions any more
      assert.ok(!list.some((l) => /old0[0-5]/.test(l)), `scrolled to the selection:\n${lines.join("\n")}`);
    } finally {
      for (const n of names) { fs.rmSync(path.join(tmp, ".clamux/saved", `${n}.json`)); fs.rmSync(path.join(tmp, ".clamux/status", `${n}.json`)); }
    }
  });

  test("deleting the selected session keeps the selection at the same place in the list", { skip: process.platform === "win32" }, async () => {
    const { Terminal } = (await import("@xterm/headless")).default;
    const names = ["zz1", "zz2", "zz3", "zz4", "zz5"]; // sorted last, after any other test's sessions
    for (const n of names) {
      fs.writeFileSync(path.join(tmp, ".clamux/saved", `${n}.json`), JSON.stringify({ cwd: tmp, agent: "claude", claudeArgs: [], notify: false, sessionId: null, transcriptPath: null, savedAt: 0 }));
    }
    const term = new Terminal({ cols: 100, rows: 30, allowProposedApi: true });
    const p = spawnPty(process.execPath, [path.join(root, "dist/cli.js")], { cols: 100, rows: 30, cwd: tmp, env: process.env });
    p.onData((d) => term.write(d));
    const selected = () => {
      const b = term.buffer.active;
      for (let i = 0; i < 30; i++) {
        const m = /▸● (\S+)/.exec(b.getLine(b.baseY + i)?.translateToString(true) ?? "");
        if (m) return m[1];
      }
      return null;
    };
    const until = async (name) => {
      for (let t = 0; t < 4000 && selected() !== name; t += 50) await sleep(50);
      assert.equal(selected(), name);
    };
    try {
      await sleep(1500);
      p.write("\x1b[A"); await until("zz5"); // up from the first line wraps to the last
      p.write("\x1b[A"); await until("zz4");
      p.write("d"); await sleep(300); p.write("y");
      await until("zz5"); // the session below took its place
      p.write("d"); await sleep(300); p.write("y");
      await until("zz3"); // the last one went: the one before it
    } finally {
      p.write("q");
      await sleep(300);
      p.kill();
      for (const n of names) fs.rmSync(path.join(tmp, ".clamux/saved", `${n}.json`), { force: true });
    }
  });

  test("groups give new sessions their defaults, and sessions can move between groups", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "grp-")));
    assert.equal(throwsCode(() => cx.setGroup("bad name!")), "INVALID");
    assert.equal(throwsCode(() => cx.setGroup("w", { dir: "/definitely/not/here" })), "INVALID");
    assert.equal(await code(cx.create("gx", { group: "nope" })), "NOT_FOUND");

    const g = cx.setGroup("w", { dir, notify: false, args: ["--model", "opus"] });
    assert.deepEqual(g, { name: "w", dir, notify: false, args: ["--model", "opus"], sessions: [] });

    const s = await cx.create("ga", { group: "w" });
    assert.equal(s.cwd, dir);
    assert.equal(s.group, "w");
    await cx.waitForIdle("ga", { timeoutMs: 8000 });
    assert.match(await cx.screen("ga"), /ready args=--settings \S+ --model opus/);
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/saved/ga.json"), "utf8"));
    assert.equal(saved.notify, false);
    assert.equal(saved.group, "w");
    // Explicit options win over the group's.
    assert.equal((await cx.create("gb", { group: "w", dir: tmp })).cwd, tmp);
    assert.deepEqual(cx.groups().map((x) => [x.name, x.sessions]), [["w", ["ga", "gb"]]]);

    // Changing a field keeps the others; null clears one.
    assert.deepEqual(cx.setGroup("w", { args: null }), { name: "w", dir, notify: false, sessions: ["ga", "gb"] });

    cx.moveToGroup("gb", null);
    assert.equal(cx.get("gb").group, null);
    assert.equal(throwsCode(() => cx.moveToGroup("gb", "nope")), "NOT_FOUND");
    cx.moveToGroup("gb", "w");
    cx.removeGroup("w");
    assert.deepEqual(cx.groups(), []);
    assert.equal(cx.get("ga").group, null);
    assert.equal(cx.get("ga").live, true); // deleting a group leaves its sessions alone
    assert.equal(throwsCode(() => cx.removeGroup("w")), "NOT_FOUND");
    for (const n of ["ga", "gb"]) { await cx.kill(n); cx.forget(n); }
  });

  for (const agent of ["codex", "agy"]) {
    test(`${agent} accounts, metrics and handoff`, async () => {
      const name = agent + "-account";
      const a = cx.addAccount(name, { agent });
      assert.equal(a.agent, agent);
      assert.equal(fs.existsSync(path.join(a.dir, "settings.json")), false);
      assert.equal(await code(cx.create("wrong", { agent: "claude", account: name })), "INVALID");
      cx.setGroup(name, { account: name, dir: tmp });
      const s = await cx.create(name, { group: name });
      assert.equal(s.agent, agent);
      assert.equal(s.account, name);
      const wait = { timeoutMs: 10000 };
      await cx.waitForIdle(name, wait);
      if (agent === "agy") assert.ok((await cx.screen(name)).includes("adc=" + a.dir));
      const before = await cx.ask(name, "first", wait);
      if (agent === "codex") assert.ok(before.transcriptPath.startsWith(a.dir));
      const usage = await cx.usage({ account: name, group: name, agyQuota: agent === "agy" });
      assert.equal(usage.total.requests, 1);
      assert.equal(usage.total.cost, 0);
      assert.ok(usage.total.tokens > 0);
      assert.equal(usage.unpricedTokens, usage.total.tokens);
      if (agent === "codex") {
        assert.equal(usage.total.tokens, 112);
        assert.equal(usage.total.cachePct, 20);
        assert.equal(usage.limits[0].five.pct, 22);
      } else {
        assert.ok(usage.estimatedTokens > 0);
        assert.match(usage.agyQuota, /Quota for agy-account 65%/);
      }
      const result = await cx.handoff(name, { model: "example" });
      assert.equal(result.generation, 2);
      const after = await cx.waitForIdle(name, wait);
      assert.notEqual(after.sessionId, before.session.sessionId);
      assert.equal(after.account, name);
      assert.ok(fs.existsSync(before.transcriptPath));
      assert.match(await cx.screen(name), /--model example/);
      assert.equal((await cx.ask(name, "again", wait)).answer, agent + "-answer: again");
      const updated = await cx.usage({ account: name, group: name });
      assert.equal(updated.total.requests, 4);
      if (agent === "codex") assert.ok(Math.abs(updated.total.cost - 0.000385) < 1e-9);
      await cx.kill(name);
      assert.equal((await cx.resume(name)).session.account, name);
      await cx.kill(name);
      cx.forget(name);
      cx.removeGroup(name);
      cx.removeAccount(name);
    });
  }

  test("Codex hooks, approval, answers, fork, resume and importing a local rollout", async () => {
    const wait = { timeoutMs: 8000 };
    cx.setGroup("code", { dir: tmp, agent: "codex", args: ["-c", "foo=true"] });
    const s = await cx.create("cdx", { group: "code" });
    assert.equal(s.agent, "codex");
    await cx.waitForIdle("cdx", wait);
    assert.match(await cx.screen("cdx"), /codex args=-c foo=true/);
    const r = await cx.ask("cdx", "hello", wait);
    assert.equal(r.answer, "codex-answer: hello");
    const id = r.session.sessionId;
    await cx.send("cdx", "ask first");
    await cx.waitFor("cdx", x => x.state === "waiting", wait);
    assert.equal(cx.lastAnswer("cdx"), null);
    await cx.press("cdx", "Enter");
    await cx.waitForIdle("cdx", wait);
    assert.equal(cx.lastAnswer("cdx"), "codex-answer: ask first");
    assert.equal((await cx.clone("cdx", "fork")).forked, true);
    const fork = await cx.waitForIdle("fork", wait);
    assert.notEqual(fork.sessionId, id);
    assert.ok((await cx.screen("fork")).includes("fork " + id));
    await cx.kill("fork");
    cx.forget("fork");
    await cx.kill("cdx");
    assert.equal((await cx.resume("cdx")).resumed, true);
    await cx.waitForIdle("cdx", wait);
    assert.ok((await cx.screen("cdx")).includes("resume " + id + " -c foo=true"));
    await cx.kill("cdx");
    cx.forget("cdx");
    await cx.create("imported", { agent: "codex", sessionId: id });
    const imported = await cx.waitForIdle("imported", wait);
    assert.equal(imported.sessionId, id);
    assert.equal(fs.realpathSync(imported.cwd), fs.realpathSync(tmp));
    assert.equal((await cx.ask("imported", "no rollout", wait)).answer, "codex-answer: no rollout");
    assert.equal(cx.lastAnswer("imported"), "codex-answer: no rollout");
    await cx.kill("imported");
    cx.forget("imported");
    cx.removeGroup("code");
  });

  test("supports Antigravity CLI (agy / gemini alias) sessions, hooks, transcripts, and --conversation resume", async () => {
    const s = await cx.create("g", { dir: tmp, agent: "gemini" });
    assert.equal(s.agent, "agy");
    assert.equal((await cx.waitForIdle("g", { timeoutMs: 8000 })).state, "idle");
    assert.ok(fs.existsSync(path.join(tmp, ".gemini/config/hooks.json")));

    const r = await cx.ask("g", "olá agy", { timeoutMs: 10000 });
    assert.equal(r.session.state, "idle");
    assert.equal(r.answer, "agy-answer: olá agy");
    assert.equal(cx.lastAnswer("g"), "agy-answer: olá agy");

    await cx.kill("g");
    const res = await cx.resume("g");
    assert.equal(res.resumed, true);
    assert.equal(res.session.agent, "agy");
    await cx.waitForIdle("g", { timeoutMs: 8000 });
    assert.match(await cx.screen("g"), /agy-ready args=--conversation agy-conv-1/);
    await cx.kill("g");
    cx.forget("g");
  });
});
