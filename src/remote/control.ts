/**
 * The running link's local control endpoint (docs/relay-integration.md §2.3): a unix socket `<link dir>/link.sock`
 * (a private 0700 directory under /tmp when that path is too long for sun_path) or a named pipe on Windows. It is
 * how `clamux remote link status|stop` talk to the link, and binding it is what keeps one link per CLAMUX_HOME:
 * no pid files, so a reused pid can never get a signal meant for the link.
 *
 * Same newline-JSON framing as the session hosts (src/ipc.ts): `{t:"status"}` -> `{t:"status", ...}`,
 * `{t:"stop"}` -> `{t:"stopping"}`. Only the owner can reach it (0700 directory, 0600 socket).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { connect, readMessages, send, type Msg } from "../ipc.js";
import { HOME_DIR } from "../paths.js";
import { RemoteError } from "./errors.js";
import { ensurePrivateDir } from "./secure-fs.js";

const MAX_SUN_PATH = 100;
/** Control messages are small; a line longer than this (without its newline) cuts the connection. */
export const MAX_CONTROL_LINE = 16 * 1024;

const ownUid = () => (typeof process.getuid === "function" ? process.getuid() : os.userInfo().uid);

export function controlEndpoint(dir: string, home = HOME_DIR): string {
  const id = crypto.createHash("sha1").update(path.resolve(home)).digest("hex").slice(0, 12);
  if (process.platform === "win32") return `\\\\.\\pipe\\clamux-link-${id}`;
  const p = path.join(dir, "link.sock");
  if (p.length <= MAX_SUN_PATH) return p;
  // Too long for sun_path: a per-user runtime directory ($XDG_RUNTIME_DIR on Linux, the per-user temp dir on macOS),
  // never a shared name in /tmp if it can be helped; our own 0700 directory inside it either way.
  const base = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  return path.join(base, `clamux-link-${ownUid()}-${id}`, "link.sock");
}

/**
 * Before talking to (or listening on) a socket: its directory must be a real directory (no symlink) of ours that
 * nobody else can enter, and the socket, if it exists, a socket of ours. Otherwise someone else could be listening.
 */
export function checkEndpoint(endpoint: string): void {
  if (process.platform === "win32") return;
  const dir = path.dirname(endpoint);
  const d = fs.lstatSync(dir);
  if (!d.isDirectory() || d.uid !== ownUid() || (d.mode & 0o077) !== 0) {
    throw new RemoteError("UNSAFE_FILE", `${dir} is not a private directory of this user; refusing to use the link socket there`);
  }
  let s: fs.Stats;
  try {
    s = fs.lstatSync(endpoint);
  } catch {
    return; // not there (yet)
  }
  // Someone else's file, or a symlink (it could point at someone else's socket): refuse. A plain file of ours cannot
  // be connected to; it is a leftover the link replaces.
  if (s.uid !== ownUid() || s.isSymbolicLink() || !(s.isSocket() || s.isFile())) {
    throw new RemoteError("UNSAFE_FILE", `${endpoint} is not a socket of this user; refusing to use it`);
  }
}

/** Opens a connection to the running link; null if no link answers there (not running). Throws if it is unsafe. */
export async function connectLink(dir: string, timeoutMs = 2000): Promise<net.Socket | null> {
  const endpoint = controlEndpoint(dir);
  try {
    checkEndpoint(endpoint);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; // no directory: nothing runs
    throw e;
  }
  try {
    return await connect(endpoint, timeoutMs);
  } catch {
    return null;
  }
}

/** Sends one request to the running link; null if no link answers (not running). */
export async function askLink(dir: string, msg: Msg, timeoutMs = 2000): Promise<Msg | null> {
  const sock = await connectLink(dir, timeoutMs);
  if (!sock) return null;
  return new Promise((resolve) => {
    const timer = setTimeout(() => (sock.destroy(), resolve(null)), timeoutMs);
    readMessages(sock, (m) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(m);
    }, MAX_CONTROL_LINE);
    sock.on("error", () => (clearTimeout(timer), resolve(null)));
    send(sock, msg);
  });
}

export interface ControlHandlers {
  status: () => Record<string, unknown>;
  stop: () => void;
  /** Any other message (pairing, revocation), with the connection it came on (a pairing keeps it open). */
  other?: (m: Msg, sock: net.Socket) => void;
}

/**
 * Listens on the control endpoint. Throws if another link already answers there (one link per CLAMUX_HOME). A
 * leftover socket file from a crashed link is replaced.
 */
export async function startControl(dir: string, handlers: ControlHandlers): Promise<{ close: () => void }> {
  if (await askLink(dir, { t: "status" }, 1000)) {
    throw new RemoteError("INVALID", "the link is already running; stop it with `clamux remote link stop`");
  }
  const endpoint = controlEndpoint(dir);
  if (process.platform !== "win32") {
    ensurePrivateDir(path.dirname(endpoint)); // the link dir, or our own 0700 directory in the runtime dir
    checkEndpoint(endpoint);
    fs.rmSync(endpoint, { force: true }); // nobody answered: a leftover
  }
  const server = net.createServer((sock) => {
    sock.on("error", () => {});
    readMessages(sock, (m) => {
      try {
        if (m.t === "status") send(sock, { t: "status", ...handlers.status() });
        else if (m.t === "stop") {
          send(sock, { t: "stopping" });
          handlers.stop();
        } else if (handlers.other) handlers.other(m, sock);
        else send(sock, { t: "error" });
      } catch {
        send(sock, { t: "error" }); // a control request never takes the link down
      }
    }, MAX_CONTROL_LINE);
  });
  // The socket is created 0600 (umask), not chmod-ed afterwards: no window where someone else could connect.
  const umask = process.platform !== "win32" ? process.umask(0o077) : null;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", (e: NodeJS.ErrnoException) =>
        reject(e.code === "EADDRINUSE" ? new RemoteError("INVALID", "the link is already running") : e));
      server.listen(endpoint, resolve);
    });
  } finally {
    if (umask !== null) process.umask(umask);
  }
  if (process.platform !== "win32") fs.chmodSync(endpoint, 0o600);
  return {
    close: () => {
      server.close();
      if (process.platform !== "win32") fs.rmSync(endpoint, { force: true });
    },
  };
}
