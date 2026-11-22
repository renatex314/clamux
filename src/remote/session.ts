/**
 * The relay session of this instance: tokens in `<link dir>/tokens.json` (0600), and the one place that refreshes
 * them. Protocol v1 §0: refresh is serialized (in this process and across processes, with a lock file). A process
 * that waited for the lock re-reads the file first, so N concurrent callers make one refresh call. A 401 ends the
 * session (tokens deleted, `clamux remote login` needed). When no answer arrives at all (network failure, timeout),
 * the same token is presented once more right away: if the first request did rotate it, the relay's 20 s grace
 * window answers the retry. Never retried on an HTTP error, and never more than once.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pidAlive } from "../registry.js";
import { checkUrl } from "./config.js";
import { RemoteError } from "./errors.js";
import { RelayHttpError, RelayNetworkError, relayRefresh, type RelayTokens } from "./relay.js";
import { ensurePrivateDir, readPrivateJson, removePrivate, writePrivate } from "./secure-fs.js";

export interface StoredSession extends RelayTokens {
  v: 1;
  /** The relay these tokens belong to; a different configured relay means "not logged in there". */
  relayUrl: string;
  /** For `clamux remote` output only. */
  email?: string;
}

/** Refresh when the access token has less than this left. */
export const REFRESH_MARGIN_MS = 60_000;
const LOCK_WAIT_MS = 30_000;
/** A lock older than this whose owner cannot be checked is considered abandoned. */
const LOCK_STALE_MS = 60_000;

export const sessionFile = (dir: string) => path.join(dir, "tokens.json");

export function loadSession(dir: string): StoredSession | null {
  const s = readPrivateJson<StoredSession>(sessionFile(dir));
  if (s === null) return null;
  if (s.v !== 1 || typeof s.refreshToken !== "string" || typeof s.accessToken !== "string" || typeof s.relayUrl !== "string") {
    throw new RemoteError("UNSAFE_FILE", `${sessionFile(dir)} is corrupt; run \`clamux remote login\``);
  }
  // The tokens only ever go back to the relay that issued them, and that address is checked like the config's.
  try {
    s.relayUrl = checkUrl(s.relayUrl, "the relay URL");
  } catch {
    throw new RemoteError("UNSAFE_FILE", `${sessionFile(dir)} names an unsafe relay address; run \`clamux remote login\``);
  }
  return s;
}

export function saveSession(dir: string, relayUrl: string, t: RelayTokens, email?: string): StoredSession {
  const s: StoredSession = { v: 1, relayUrl, ...t, ...(email ? { email } : {}) };
  writePrivate(sessionFile(dir), JSON.stringify(s));
  return s;
}

export function clearSession(dir: string): void {
  removePrivate(sessionFile(dir));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** In-process queue per link directory, so two calls in one process never race for the lock file. */
const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` holding the link directory's lock: first this process's queue, then an exclusive lock file
 * (`refresh.lock`, created with O_EXCL; holds `pid` and a random tag). An abandoned lock (owner dead, or older than
 * LOCK_STALE_MS) is taken over.
 */
export async function withSessionLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  return withLock(dir, "refresh.lock", fn);
}

/**
 * The same lock for any file of the link directory: `name` is the lock file (`devices.lock` guards devices.json).
 * Read-modify-write of a shared file goes inside it, re-reading the file first.
 */
export async function withLock<T>(dir: string, name: string, fn: () => Promise<T>): Promise<T> {
  const key = `${path.resolve(dir)}\0${name}`;
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => withFileLock(dir, name, fn));
  queues.set(key, run);
  try {
    return await run;
  } finally {
    if (queues.get(key) === run) queues.delete(key);
  }
}

async function withFileLock<T>(dir: string, name: string, fn: () => Promise<T>): Promise<T> {
  ensurePrivateDir(dir);
  const file = path.join(dir, name);
  const tag = `${process.pid}:${crypto.randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify({ tag, pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const stale = abandonedLock(file);
    if (stale !== null) {
      takeOver(file, stale, tag);
      continue;
    }
    if (Date.now() > deadline) throw new RemoteError("TIMEOUT", `another clamux process holds ${file}; try again`);
    await sleep(50);
  }
  try {
    return await fn();
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(file, "utf8")) as { tag?: string };
      if (cur.tag === tag) fs.rmSync(file, { force: true });
    } catch {
      // already gone
    }
  }
}

/**
 * Takes an abandoned lock out of the way atomically: rename it to a name of our own, then check that what we moved
 * is the abandoned lock we judged. If another waiter replaced it in between (we moved a live lock), put that one
 * back with link(), which never overwrites, and leave the field to it.
 */
function takeOver(file: string, stale: string, tag: string): void {
  sweepAside(file);
  const aside = `${file}.${tag.replace(/[^A-Za-z0-9]/g, "")}.stale`;
  try {
    fs.renameSync(file, aside);
  } catch {
    return; // someone else moved it first
  }
  if (readLock(aside) !== stale) {
    try {
      fs.linkSync(aside, file);
    } catch {
      // a newer lock is already there; the one we moved is lost (its owner will fail its release check only)
    }
  }
  fs.rmSync(aside, { force: true });
}

/** Removes `refresh.lock.*.stale` left by a takeover that died half-way (seconds old: no takeover is still on it). */
function sweepAside(file: string): void {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.startsWith(prefix) || !n.endsWith(".stale")) continue;
    const f = path.join(dir, n);
    try {
      if (Date.now() - fs.statSync(f).ctimeMs > 5_000) fs.rmSync(f, { force: true });
    } catch {
      // gone already
    }
  }
}

function readLock(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** The lock's contents if it is abandoned (owner dead, or older than LOCK_STALE_MS), else null. */
function abandonedLock(file: string): string | null {
  const raw = readLock(file);
  if (raw === null) return null;
  try {
    const cur = JSON.parse(raw) as { pid?: number; at?: number };
    if (typeof cur.pid === "number" && !pidAlive(cur.pid)) return raw;
    return typeof cur.at !== "number" || Date.now() - cur.at > LOCK_STALE_MS ? raw : null;
  } catch {
    // half-written: abandoned only if it has been like that for a while
    try {
      return Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS ? raw : null;
    } catch {
      return null;
    }
  }
}

const fresh = (s: StoredSession, marginMs: number) => Date.parse(s.accessTokenExpiresAt) - Date.now() > marginMs;

export const SESSION_ENDED_MESSAGE = "your remote session has ended (logged out, revoked or expired); run `clamux remote login`";

/**
 * A valid access token for `relayUrl`, refreshing it if needed (once, under the lock). Throws NOT_LOGGED_IN,
 * SESSION_ENDED (tokens deleted) or UNREACHABLE (tokens kept; no retry here).
 */
export async function getAccessToken(dir: string, relayUrl: string, marginMs = REFRESH_MARGIN_MS): Promise<string> {
  const notLoggedIn = () => new RemoteError("NOT_LOGGED_IN", "not logged in; run `clamux remote login`");
  const quick = loadSession(dir);
  if (!quick || quick.relayUrl !== relayUrl) throw notLoggedIn();
  if (fresh(quick, marginMs)) return quick.accessToken;

  return withSessionLock(dir, async () => {
    const s = loadSession(dir); // someone may have refreshed (or logged out) while we waited
    if (!s || s.relayUrl !== relayUrl) throw notLoggedIn();
    if (fresh(s, marginMs)) return s.accessToken;
    let t: RelayTokens;
    try {
      try {
        t = await relayRefresh(relayUrl, s.refreshToken);
      } catch (e) {
        if (!(e instanceof RelayNetworkError)) throw e;
        t = await relayRefresh(relayUrl, s.refreshToken); // the answer may have been lost: one immediate retry
      }
    } catch (e) {
      if (e instanceof RelayHttpError && e.status === 401) {
        clearSession(dir);
        throw new RemoteError("SESSION_ENDED", SESSION_ENDED_MESSAGE);
      }
      throw e;
    }
    return saveSession(dir, relayUrl, t, s.email).accessToken;
  });
}
