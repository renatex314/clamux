import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { connect, readMessages, send } from "./ipc.js";
import { pidAlive, readRegistry } from "./registry.js";
import { fail, type Result } from "./sessions.js";
import { markSeen } from "./status.js";

export const PREFIX = "\x02"; // Ctrl-b: Ctrl-b d detaches, Ctrl-b Ctrl-b sends a literal Ctrl-b
const ALT_SCREEN_ON = "\x1b[?1049h";
/**
 * Leaves the terminal the way we found it. While attached, the app can switch the real terminal into modes
 * (Claude Code turns on the kitty keyboard protocol, modifyOtherKeys, mouse and focus reporting); left on,
 * they would garble the dashboard or the shell after detaching.
 */
const RESTORE_TERMINAL =
  "\x1b[=0;1u" + // clear keyboard flags before leaving the alternate screen (each screen has its own flags)
  "\x1b[?1049l\x1b[?25h" + // main screen, cursor visible
  "\x1b[=0;1u\x1b[>4;0m" + // kitty keyboard flags off, modifyOtherKeys off
  "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?2031l" + // mouse, focus, paste, theme reports
  "\x1b[?9001l"; // Windows Terminal's win32-input-mode

/**
 * Windows' ConPTY asks its terminal for win32-input-mode whenever the app under it reconfigures console input
 * (Claude Code does on every renderer switch, e.g. `/tui default`). Passed on, it makes Windows Terminal send every
 * key as a `CSI Vk;Sc;Uc;Kd;Cs;Rc _` record, for key down and up. The session host's ConPTY reads plain VT input
 * just as well, so the request is dropped on the way to the real terminal.
 */
const WIN32_INPUT_ON = "\x1b[?9001h";

/** Removes the win32-input-mode request from output, also when it is split between two writes. */
export function createOutputFilter(): (d: string) => string {
  let carry = "";
  return (d) => {
    let data = (carry + d).split(WIN32_INPUT_ON).join("");
    carry = "";
    for (let n = Math.min(WIN32_INPUT_ON.length - 1, data.length); n >= 2; n--) {
      if (data.endsWith(WIN32_INPUT_ON.slice(0, n))) {
        carry = data.slice(-n);
        data = data.slice(0, -n);
        break;
      }
    }
    return data;
  };
}

/**
 * Splits terminal input into keys and whole control sequences. Claude Code switches the terminal into an
 * enhanced keyboard mode (kitty protocol, xterm modifyOtherKeys), where Ctrl-b arrives as an escape sequence
 * instead of \x02, and turns on mouse and focus reports, which arrive between any two keys.
 */
const TOKEN = /\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bO[\s\S]|[\s\S]/gu;
/** A control sequence cut off at the end of a read; it is completed by the next one. */
const PARTIAL = /\x1b\[[\x30-\x3f]+[\x20-\x2f]*$/u;
/** Kitty's codes for the modifier keys themselves (Shift, Ctrl, Alt, Super, ... pressed alone). */
const isModifierKey = (code: number) => code >= 57441 && code <= 57454;

type KeyKind = "ctrl-b" | "d" | "neutral" | "other";

/**
 * What a token means for the detach prefix. "neutral" is input that is not a key press - a key release, a
 * modifier key alone, a mouse or focus report, a terminal reply - and must not cancel a pending Ctrl-b.
 */
export function keyKind(tok: string): KeyKind {
  if (tok === PREFIX) return "ctrl-b";
  if (tok === "d" || tok === "D") return "d"; // D: Caps Lock on
  if (/^\x1b\[[<?>=]/u.test(tok) || /^\x1b\[[IO]$/u.test(tok) || /^\x1b\]/u.test(tok) || /^\x1b\[\d+;\d+R$/u.test(tok)) {
    return "neutral"; // mouse (SGR), terminal replies, focus in/out, OSC replies, cursor position
  }
  // Windows Terminal's win32-input-mode: CSI Vk ; Sc ; Uc ; Kd ; Cs ; Rc _ (Kd: 1 down, 0 up; Uc: the character)
  const win = /^\x1b\[(\d*);(\d*);(\d*);(\d*);(\d*);(\d*)_$/u.exec(tok);
  if (win) {
    const vk = Number(win[1] || 0), uc = Number(win[3] || 0), down = win[4] === "1";
    if (!down || vk === 16 || vk === 17 || vk === 18 || vk === 20 || vk === 91 || vk === 92) return "neutral"; // key up, Shift/Ctrl/Alt/Caps/Win alone
    if (uc === 2) return "ctrl-b";
    if (uc === 100 || uc === 68) return "d";
    return "other";
  }
  let code: number, mods: number;
  // kitty: CSI code[:shifted[:base]] ; mods[:event] [; text] u
  const kitty = /^\x1b\[(\d+)(?::\d*)*(?:;(\d*)(?::(\d+))?)?(?:;[\d:]*)?u$/u.exec(tok);
  if (kitty) {
    code = Number(kitty[1]);
    mods = Number(kitty[2] || 1);
    if (kitty[3] === "3" || isModifierKey(code)) return "neutral"; // key release, or Ctrl/Shift/... alone
  } else {
    const mok = /^\x1b\[27;(\d+);(\d+)~$/u.exec(tok);
    if (!mok) return "other";
    mods = Number(mok[1]);
    code = Number(mok[2]);
  }
  const held = (mods - 1) & 0b111111; // Caps Lock (64) and Num Lock (128) do not count
  if ((code === 98 || code === 66) && held === 4) return "ctrl-b";
  if ((code === 100 || code === 68) && (held === 0 || held === 1)) return "d";
  return "other";
}

/**
 * The Ctrl-b prefix, as tmux has it: Ctrl-b d detaches, Ctrl-b Ctrl-b sends a literal Ctrl-b, Ctrl-b and any
 * other key sends both. Feed it every read from the terminal; it returns what to forward to the session.
 */
export function createPrefixFilter(): (chunk: string) => { out: string; detach: boolean } {
  let pending: string | null = null; // the Ctrl-b that started the prefix, as the terminal sent it
  let carry = "";
  return (chunk) => {
    let data = carry + chunk;
    carry = PARTIAL.exec(data)?.[0] ?? "";
    if (carry) data = data.slice(0, -carry.length);
    let out = "";
    for (const tok of data.match(TOKEN) ?? []) {
      const kind = keyKind(tok);
      if (kind === "neutral") out += tok;
      else if (pending === null) {
        if (kind === "ctrl-b") pending = tok;
        else out += tok;
      } else if (kind === "d") {
        return { out, detach: true };
      } else {
        out += kind === "ctrl-b" ? tok : pending + tok;
        pending = null;
      }
    }
    return { out, detach: false };
  };
}

/**
 * Turns the terminal's output processing off (`stty -opost`) or back on. Node's raw mode keeps it on, so every
 * "\n" written becomes "\r\n". An app under a pty in raw mode can rely on a bare "\n" moving down without going
 * back to column 0 (Antigravity CLI does, then moves sideways with CSI n D); relayed through a terminal that adds
 * the "\r", its drawing comes out shifted. While attached, bytes go to the terminal exactly as the app wrote them.
 */
function outputProcessing(on: boolean): void {
  if (process.platform === "win32") return;
  try {
    spawnSync("stty", [on ? "opost" : "-opost"], { stdio: ["inherit", "ignore", "ignore"] });
  } catch {
    // leave the terminal as it is
  }
}

/** Connects this terminal to the session until the user detaches or the session exits. */
export async function attachSession(name: string): Promise<Result> {
  const info = readRegistry(name);
  if (!info || !pidAlive(info.pid)) return fail("NOT_FOUND", `no live session '${name}'`);
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY) return fail("INVALID", "attach needs an interactive terminal");

  let sock;
  try {
    sock = await connect(info.endpoint);
  } catch (e) {
    return fail("HOST_FAILED", e instanceof Error ? e.message : String(e));
  }

  return new Promise<Result>((resolve) => {
    const s = sock;
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      stdin.off("data", onKey);
      stdout.off("resize", onResize);
      try {
        stdin.setRawMode(false);
      } catch {
        // not a TTY anymore
      }
      outputProcessing(true);
      stdin.pause();
      stdout.write(RESTORE_TERMINAL);
      s.destroy();
      markSeen(name); // whatever it said while attached has been on screen
      resolve({ ok: true });
    };

    const onResize = () => send(s, { t: "resize", cols: stdout.columns, rows: stdout.rows });

    const filter = createPrefixFilter();
    // CLAMUX_DEBUG_KEYS=<file>: records what the terminal sends and the keyboard/screen modes the app asks it for,
    // to diagnose keys the prefix does not catch in a particular terminal.
    const debugFile = process.env.CLAMUX_DEBUG_KEYS;
    const debug = (what: string, data: string) => {
      if (!debugFile) return;
      try {
        fs.appendFileSync(debugFile, `${new Date().toISOString()} ${what} ${JSON.stringify(data)}\n`);
      } catch {
        // diagnostics only
      }
    };
    const MODES = /\x1b\[[<>=?][0-9;:]*[a-zA-Z]|\x1b\[\?[0-9;]*[hl]/gu;
    const onKey = (chunk: string) => {
      if (debugFile) {
        const kinds = (chunk.match(TOKEN) ?? []).map((t) => keyKind(t)).filter((k) => k !== "other");
        debug("in", chunk + (kinds.length ? ` [${kinds.join(" ")}]` : ""));
      }
      const { out, detach } = filter(chunk);
      if (out) send(s, { t: "input", d: out });
      if (detach) {
        send(s, { t: "detach" });
        finish();
      }
    };

    const outFilter = createOutputFilter();
    readMessages(s, (m) => {
      if (m.t === "snapshot" || m.t === "out") {
        const raw = String(m.d ?? "");
        if (debugFile) for (const mode of raw.match(MODES) ?? []) debug(m.t === "out" ? "mode" : "snapshot-mode", mode);
        stdout.write(outFilter(raw));
      }
      else if (m.t === "exit") finish();
    });
    s.on("close", finish);
    s.on("error", finish);

    stdout.write(ALT_SCREEN_ON + "\x1b[?9001l"); // plain keys, even if an earlier client left win32-input-mode on
    stdin.setRawMode(true);
    outputProcessing(false);
    stdin.setEncoding("utf8");
    stdin.resume();
    stdin.on("data", onKey);
    stdout.on("resize", onResize);
    send(s, { t: "attach", cols: stdout.columns, rows: stdout.rows });
  });
}
