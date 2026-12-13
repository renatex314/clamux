/**
 * RPC inside a device's KK channel (protocol v1 §5, ADR 0002 §4). One `RpcConnection` per channel: requests are
 * JSON, ids must grow, only allow-listed ops run, arguments are checked by strict schemas (unknown fields refused).
 *
 * Reads: `list`, `get`, `groups`, `screen`, `lastAnswer`. Marks: `markRead`. Actions: `send`, `press`, `create`,
 * `kill`, `resume`, `rename`. Live events: `subscribe` / `unsubscribe`. Never `forget`, `clean`, `attach` or `clone`.
 * An action is run once per request and never repeated by the link (a reconnecting app decides itself); a repeated
 * or lower `id` is BAD_REQUEST. Errors carry fixed messages: no local error text goes to the phone. The audit log
 * gets metadata only (op, session name, ok or error code), never the text of a `send`.
 *
 * Replies over 60,000 bytes go in `chunk` messages: the UTF-8 bytes of the complete reply JSON, split, base64url in
 * `data`, numbered from 0, `more: false` on the last; the device joins them and parses the result as one reply.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Clamux, type Session } from "../client.js";
import { ClamuxError } from "../errors.js";

/** Largest plaintext per message (protocol v1 §5). */
export const MAX_PLAINTEXT = 60_000;
/** Longest `send` text, in characters (after normalizing). */
export const MAX_SEND_CHARS = 16_000;
/** Most keys in one `press`. */
export const MAX_PRESS_KEYS = 16;
/** Most live sessions the remote channel may have created, per instance (above that: RATE). */
export const MAX_REMOTE_SESSIONS = 20;
/** Least time between two remote `create`s, per instance (sooner: RATE). */
export const MIN_CREATE_INTERVAL_MS = 5_000;
/** Live events: how often states and the subscribed screen are looked at; at most one `screen` event per tick. */
export const EVENT_TICK_MS = 500;

/**
 * BUSY = the session is working/waiting (a `send` may be forced after the user confirms); RATE = too many requests in
 * flight on this channel (retry later; forcing means nothing there).
 */
/** Why a RATE: the app switches on this, never on the message text. */
export type RateReason = "sessions_cap" | "create_interval" | "in_flight";

type ErrorCode = "BUSY" | "RATE" | "NOT_FOUND" | "TIMEOUT" | "DENIED" | "BAD_REQUEST" | "INTERNAL";

/** Named keys only (ADR 0002 §4); free text goes through `send`. */
export const PRESS_KEYS = [
  "Enter", "Escape", "Tab", "Up", "Down", "Left", "Right", "BSpace", "Space", "C-c", "y", "n",
  "1", "2", "3", "4", "5", "6", "7", "8", "9",
] as const;

// Remote names start with a letter or digit (a leading "-" or "_" is never a new name from the phone). The local
// `validName` stays as it is: it also accepts names that already exist.
export const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const name = z.string().regex(REMOTE_NAME);
const OPS = {
  list: z.strictObject({}),
  groups: z.strictObject({}),
  get: z.strictObject({ name }),
  screen: z.strictObject({ name }),
  lastAnswer: z.strictObject({ name }),
  markRead: z.strictObject({ name }),
  send: z.strictObject({ name, text: z.string().max(MAX_SEND_CHARS * 2), force: z.boolean().optional() }),
  press: z.strictObject({ name, keys: z.array(z.enum(PRESS_KEYS)).min(1).max(MAX_PRESS_KEYS) }),
  // Only these four (ADR 0002 §4): never claudeArgs/args, sessionId, account, notify or any flag.
  create: z.strictObject({
    name, group: name.optional(), dir: z.string().min(1).max(4096).optional(), agent: z.enum(["claude", "codex", "agy", "gemini"]).optional(),
  }),
  kill: z.strictObject({ name }),
  resume: z.strictObject({ name }),
  rename: z.strictObject({ name, to: name }),
  subscribe: z.strictObject({ states: z.boolean(), screen: name.nullable() }),
  unsubscribe: z.strictObject({}),
} as const;
type Op = keyof typeof OPS;
type Args = { name?: string; text?: string; force?: boolean; keys?: string[]; group?: string; dir?: string;
  agent?: "claude" | "codex" | "agy" | "gemini"; to?: string; states?: boolean; screen?: string | null };
/** Ops worth a line in the audit log even when they succeed (reads are logged only when they fail). */
const AUDITED = new Set<Op>(["markRead", "send", "press", "create", "kill", "resume", "rename", "subscribe", "unsubscribe"]);

const request = z.strictObject({
  id: z.number().int().min(0).max(0xffff_ffff),
  op: z.string().max(32),
  args: z.record(z.string(), z.unknown()).optional(),
});

/** What a session looks like to the phone: no local transcript path or conversation id. */
export function sessionView(s: Session) {
  return {
    name: s.name, agent: s.agent, state: s.state, unread: s.unread, detail: s.detail, ageS: s.ageS, cwd: s.cwd,
    live: s.live, resumable: s.resumable, group: s.group, account: s.account, waitingOn: s.waitingOn,
  };
}

const enc = new TextEncoder();

/** The reply as one message, or as chunk messages when it is over MAX_PLAINTEXT. */
export function encodeReply(reply: object, max = MAX_PLAINTEXT): Uint8Array[] {
  const bytes = enc.encode(JSON.stringify(reply));
  if (bytes.length <= max) return [bytes];
  const id = (reply as { id: number }).id;
  // base64url grows 4/3; leave room for the JSON around `data`.
  const per = Math.floor((max - 96) * 3 / 4);
  const out: Uint8Array[] = [];
  for (let off = 0, n = 0; off < bytes.length; off += per, n++) {
    const data = Buffer.from(bytes.subarray(off, off + per)).toString("base64url");
    out.push(enc.encode(JSON.stringify({ id, chunk: n, more: off + per < bytes.length, data })));
  }
  return out;
}

class RpcFail extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly reason?: RateReason) {
    super(message);
  }
}

/**
 * The `send` text as it is typed: CR LF and lone CR become LF (a CR would submit early), a tab becomes four spaces
 * (Tab is a key in the agent's TUI: Claude Code toggles thinking with it). Any other control character (C0, DEL,
 * C1, so no ESC and no way to end the bracketed paste the host wraps the text in) and lone surrogates are refused.
 */
export function normalizeSendText(text: string): string | null {
  const t = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(t)) return null;
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t)) return null; // lone surrogate
  if (t.length > MAX_SEND_CHARS || t.trim() === "") return null;
  return t;
}

function realDir(p: string): string | null {
  try {
    const r = fs.realpathSync(p);
    return fs.statSync(r).isDirectory() ? r : null;
  } catch {
    return null;
  }
}
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/**
 * Where a remote `create` may start a session. Policy: an absolute path with no `.`/`..` segment, to an existing
 * directory that, with symlinks resolved, is inside the user's home or inside the group's own directory (set
 * locally). Left out: the group's directory, else the home (never the link's own working directory).
 */
export function remoteCreateDir(dir: string | undefined, groupDir: string | undefined, home = os.homedir()): string {
  const homeReal = realDir(home);
  const groupReal = groupDir && path.isAbsolute(groupDir) ? realDir(groupDir) : null;
  // A group whose folder is a filesystem root ("/", "C:\\") would make the whole disk a valid base: never.
  if (groupReal && path.parse(groupReal).root === groupReal) throw new RpcFail("DENIED", "that group's folder is a filesystem root");
  if (dir === undefined) {
    const d = groupReal ?? homeReal;
    if (!d) throw new RpcFail("BAD_REQUEST", "no directory to start in");
    return d;
  }
  if (dir.includes("\0") || !path.isAbsolute(dir)) throw new RpcFail("BAD_REQUEST", "dir must be an absolute path");
  if (dir.split(/[\\/]+/).some((seg) => seg === ".." || seg === ".")) throw new RpcFail("BAD_REQUEST", "dir must not contain . or ..");
  const real = realDir(dir);
  if (!real) throw new RpcFail("BAD_REQUEST", "dir is not an existing directory");
  if (!((homeReal && inside(real, homeReal)) || (groupReal && inside(real, groupReal)))) {
    throw new RpcFail("DENIED", "dir must be inside your home folder or the group's folder");
  }
  return real;
}

/**
 * What the remote channel has created, shared by every channel of one link (one per instance): the sessions it made
 * (by name, followed through `rename`) and when it last started a `create`. In memory: a restart of the link starts
 * a new count.
 */
export class RemoteCreates {
  readonly names = new Set<string>();
  lastAt = 0;
}

export interface RpcOptions {
  /** Shared by the channels of a link; without it (a bare RpcConnection) creates are not limited. */
  creates?: RemoteCreates;
  /** Lower the limits (tests and the link's test knobs; never raised above MAX_REMOTE_SESSIONS / MIN_CREATE_INTERVAL_MS). */
  maxRemoteSessions?: number;
  createIntervalMs?: number;
  now?: () => number;
  /** A live event for the device (the channel encrypts and sends it, if it is still open). */
  emit?: (plaintext: Uint8Array) => void;
  /** Audit log: metadata only. */
  log?: (line: string) => void;
  /** For tests: the home that bounds remote `create` directories. */
  home?: string;
  tickMs?: number;
}

export class RpcConnection {
  private lastId = -1;
  private sub: { states: boolean; screen: string | null } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private prevStates: Map<string, string> | null = null;
  private lastScreen: string | null = null;
  private closed = false;

  constructor(private readonly cx: Clamux = new Clamux(), private readonly o: RpcOptions = {}) {}

  /** The channel is gone: stop every live event. */
  close(): void {
    this.closed = true;
    this.stopEvents();
  }

  /** The reply to a request refused for load (too many pending): RATE, with its id when it has one. Its id is not used up. */
  rate(plaintext: Uint8Array): Uint8Array[] {
    let id: number | null = null;
    try {
      const v = JSON.parse(new TextDecoder().decode(plaintext)) as { id?: unknown };
      if (typeof v?.id === "number" && Number.isInteger(v.id)) id = v.id;
    } catch {
      // keep null
    }
    return encodeReply({ id, ok: false, error: { code: "RATE", reason: "in_flight" satisfies RateReason, message: "too many requests in flight; try again" } });
  }

  /** Handles one plaintext request; returns the plaintext messages to send back (in order). */
  async handle(plaintext: Uint8Array): Promise<Uint8Array[]> {
    const fail = (id: number | null, code: ErrorCode, message: string, reason?: RateReason) =>
      encodeReply({ id, ok: false, error: { code, ...(reason ? { reason } : {}), message } });
    if (plaintext.length > MAX_PLAINTEXT) return fail(null, "BAD_REQUEST", "request too large");
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
    } catch {
      return fail(null, "BAD_REQUEST", "not JSON");
    }
    const req = request.safeParse(raw);
    if (!req.success) return fail(null, "BAD_REQUEST", "malformed request");
    const { id, op } = req.data;
    if (id <= this.lastId) return fail(id, "BAD_REQUEST", "id must grow");
    this.lastId = id;

    if (!Object.hasOwn(OPS, op)) {
      this.audit("denied", undefined, "DENIED");
      return fail(id, "DENIED", "unknown op");
    }
    const args = OPS[op as Op].safeParse(req.data.args ?? {});
    if (!args.success) {
      this.audit(op, undefined, "BAD_REQUEST");
      return fail(id, "BAD_REQUEST", "invalid args");
    }
    const a = args.data as Args;
    try {
      const result = await this.run(op as Op, a);
      if (AUDITED.has(op as Op)) this.audit(op, a.name, "ok");
      return encodeReply({ id, ok: true, result });
    } catch (e) {
      const [code, message, reason] = errorOf(e);
      this.audit(op, a.name, reason ? `${code}:${reason}` : code);
      return fail(id, code, message, reason);
    }
  }

  private audit(op: string, session: string | undefined, outcome: string): void {
    // Only names that passed the schema reach here; never args such as the text of a send.
    this.o.log?.(`rpc ${op}${session ? ` ${session}` : ""}: ${outcome}`);
  }

  private async run(op: Op, a: Args): Promise<unknown> {
    const cx = this.cx;
    const must = (n: string) => {
      const s = cx.get(n);
      if (!s) throw new ClamuxError("NOT_FOUND", "no such session");
      return s;
    };
    switch (op) {
      case "list":
        return cx.list().map(sessionView);
      case "groups":
        // `dir` (where new sessions of the group start) is what the app shows; args, account and agent stay local.
        return cx.groups().map((g) => ({ name: g.name, dir: g.dir ?? null, sessions: g.sessions }));
      case "get":
        return sessionView(must(a.name as string));
      case "screen":
        // Asked of the host (exact); `peek` would read the screen file. Never `attach`: it resizes the real session.
        return { text: await cx.screen(a.name as string) };
      case "lastAnswer":
        must(a.name as string);
        return { text: cx.lastAnswer(a.name as string) };
      case "markRead":
        cx.markRead(a.name as string);
        return {};
      case "send": {
        const text = normalizeSendText(a.text as string);
        if (text === null) throw new RpcFail("BAD_REQUEST", "text: empty, too long, or with control characters other than newline");
        // BUSY while working/waiting unless the request says force (the app asks the user first).
        await cx.send(a.name as string, text, { force: a.force === true });
        return {};
      }
      case "press":
        must(a.name as string);
        await cx.press(a.name as string, ...(a.keys as string[]));
        return {};
      case "create": {
        const groups = cx.groups();
        const g = a.group !== undefined ? groups.find((x) => x.name === a.group) : undefined;
        if (a.group !== undefined && !g) throw new RpcFail("NOT_FOUND", "no such group");
        const dir = remoteCreateDir(a.dir, g?.dir, this.o.home);
        this.checkCreateRate();
        // Only name/group/dir/agent: the group's defaults (agent, args, account, notify) apply as for a local create.
        const s = await cx.create(a.name as string, {
          dir, ...(a.group !== undefined ? { group: a.group } : {}), ...(a.agent !== undefined ? { agent: a.agent } : {}),
        });
        this.o.creates?.names.add(s.name);
        return sessionView(s);
      }
      case "kill":
        must(a.name as string);
        await cx.kill(a.name as string);
        return {};
      case "resume":
        // A remote-created session coming back counts again (kill + resume must not get round the cap).
        if (this.o.creates?.names.has(a.name as string)) this.checkCap(a.name as string);
        return sessionView((await cx.resume(a.name as string)).session);
      case "rename": {
        const s = await cx.rename(a.name as string, a.to as string);
        const c = this.o.creates;
        if (c?.names.delete(a.name as string)) c.names.add(s.name);
        return sessionView(s);
      }
      case "subscribe": {
        if (a.screen) must(a.screen);
        // One subscription per channel, so at most one screen: a new subscribe replaces the old one.
        this.sub = { states: a.states === true, screen: a.screen ?? null };
        this.prevStates = null;
        this.lastScreen = null;
        if (!this.sub.states && !this.sub.screen) this.stopEvents();
        else this.startEvents();
        return { states: this.sub.states, screen: this.sub.screen };
      }
      case "unsubscribe":
        this.sub = null;
        this.stopEvents();
        return {};
    }
  }

  /** Live sessions the remote channel made (names of sessions that no longer exist are forgotten). */
  private liveRemote(): number {
    const c = this.o.creates as RemoteCreates;
    let n = 0;
    for (const nm of [...c.names]) {
      const s = this.cx.get(nm);
      if (!s) c.names.delete(nm);
      else if (s.live) n++;
    }
    return n;
  }

  private checkCap(except?: string): void {
    if (!this.o.creates) return;
    const max = Math.min(MAX_REMOTE_SESSIONS, this.o.maxRemoteSessions ?? MAX_REMOTE_SESSIONS);
    const live = this.liveRemote() - (except !== undefined && this.cx.get(except)?.live ? 1 : 0);
    if (live >= max) throw new RpcFail("RATE", "too many sessions created from the phone; close one first", "sessions_cap");
  }

  /** The limits on a remote `create`: at most MAX_REMOTE_SESSIONS alive, at least MIN_CREATE_INTERVAL_MS apart. */
  private checkCreateRate(): void {
    const c = this.o.creates;
    if (!c) return;
    this.checkCap();
    const now = (this.o.now ?? Date.now)();
    const gap = Math.min(MIN_CREATE_INTERVAL_MS, this.o.createIntervalMs ?? MIN_CREATE_INTERVAL_MS);
    if (now - c.lastAt < gap) throw new RpcFail("RATE", "creating sessions too fast; wait a few seconds", "create_interval");
    c.lastAt = now; // set before the create starts: a failing create costs its interval too
  }

  // -- live events --

  private startEvents(): void {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.o.tickMs ?? EVENT_TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  private stopEvents(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.closed || !this.sub) return;
    this.ticking = true;
    try {
      const sub = this.sub;
      if (sub.states) {
        const now = this.cx.list();
        const prev = this.prevStates;
        if (prev) {
          for (const s of now) {
            const from = prev.get(s.name);
            if (from !== s.state) this.emit({ ev: "state", name: s.name, from: from ?? null, to: s.state, session: sessionView(s) });
          }
        }
        this.prevStates = new Map(now.map((s) => [s.name, s.state]));
      }
      if (sub.screen) {
        let text: string | null = null;
        try {
          text = await this.cx.screen(sub.screen);
        } catch {
          text = null; // not running right now: nothing to show
        }
        // Only when it changed; one per tick, so at most 1000/tickMs per second.
        if (text !== null && text !== this.lastScreen && this.sub === sub) {
          this.lastScreen = text;
          this.emit({ ev: "screen", name: sub.screen, text });
        }
      }
    } catch {
      // a bad tick never stops the channel
    } finally {
      this.ticking = false;
    }
  }

  private emit(ev: { ev: string; text?: string; [k: string]: unknown }): void {
    if (this.closed || !this.o.emit) return;
    let bytes = enc.encode(JSON.stringify(ev));
    // Events are not chunked: a screen that does not fit keeps its last lines (what changed most recently).
    while (bytes.length > MAX_PLAINTEXT && typeof ev.text === "string") {
      ev.text = ev.text.slice(Math.ceil(ev.text.length / 10));
      bytes = enc.encode(JSON.stringify(ev));
    }
    if (bytes.length <= MAX_PLAINTEXT) this.o.emit(bytes);
  }
}

/** Protocol error code and a fixed message: local error text (paths, account names) never goes to the phone. */
function errorOf(e: unknown): [ErrorCode, string, RateReason?] {
  if (e instanceof RpcFail) return [e.code, e.message, e.reason];
  if (e instanceof ClamuxError) {
    switch (e.code) {
      case "NOT_FOUND": return ["NOT_FOUND", "no such session"];
      case "BUSY": return ["BUSY", "the session is busy; send with force after asking the user"];
      case "TIMEOUT": return ["TIMEOUT", "timeout"];
      case "EXISTS": return ["BAD_REQUEST", "that name is taken"];
      case "INVALID": return ["BAD_REQUEST", "not possible for this session"];
      default: return ["INTERNAL", "internal error"];
    }
  }
  return ["INTERNAL", "internal error"];
}
