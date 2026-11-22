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

export function controlEndpoint(dir: string, home = HOME_DIR): string {
  const id = crypto.createHash("sha1").update(path.resolve(home)).digest("hex").slice(0, 12);
  if (process.platform === "win32") return `\\\\.\\pipe\\clamux-link-${id}`;
  const p = path.join(dir, "link.sock");
  if (p.length <= MAX_SUN_PATH) return p;
  const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().uid;
  return path.join("/tmp", `clamux-link-${uid}-${id}`, "link.sock");
}

/** Sends one request to the running link; null if no link answers (not running). */
export async function askLink(dir: string, msg: Msg, timeoutMs = 2000): Promise<Msg | null> {
  let sock: net.Socket;
  try {
    sock = await connect(controlEndpoint(dir), timeoutMs);
  } catch {
    return null;
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => (sock.destroy(), resolve(null)), timeoutMs);
    readMessages(sock, (m) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(m);
    });
    sock.on("error", () => (clearTimeout(timer), resolve(null)));
    send(sock, msg);
  });
}

export interface ControlHandlers {
  status: () => Record<string, unknown>;
  stop: () => void;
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
    ensurePrivateDir(path.dirname(endpoint)); // the link dir, or our own 0700 directory under /tmp
    fs.rmSync(endpoint, { force: true }); // nobody answered: a leftover
  }
  const server = net.createServer((sock) => {
    sock.on("error", () => {});
    readMessages(sock, (m) => {
      if (m.t === "status") send(sock, { t: "status", ...handlers.status() });
      else if (m.t === "stop") {
        send(sock, { t: "stopping" });
        handlers.stop();
      } else send(sock, { t: "error" });
    });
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
