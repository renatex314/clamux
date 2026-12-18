/**
 * Private files of remote access ($CLAMUX_HOME/link/): directory 0700, files 0600, written atomically (temp file
 * created exclusively with mode 0600, then renamed). On Windows POSIX modes do not exist; the profile ACL is the
 * protection (see docs/relay-integration.md §3).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { renameRetry } from "../atomic.js";
import { RemoteError } from "./errors.js";
import { restrictDir } from "./windows.js";

const POSIX = process.platform !== "win32";

const ownUid = () => (typeof process.getuid === "function" ? process.getuid() : undefined);

/** Directories this process already restricted on Windows (one icacls per directory and process). */
const restricted = new Set<string>();

/**
 * Creates `dir` as 0700 (or tightens an existing one), and refuses a symlink or a directory owned by someone else.
 * Windows: the same through the directory's ACL (only the current user, see windows.ts), for a new directory and
 * for one that already existed; a directory that cannot be restricted is not used.
 */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!POSIX) {
    const key = path.resolve(dir);
    if (restricted.has(key)) return;
    if (!fs.lstatSync(dir).isDirectory()) throw new RemoteError("UNSAFE_FILE", `${dir} is not a directory`);
    if (!restrictDir(dir)) throw new RemoteError("UNSAFE_FILE", `could not restrict the permissions of ${dir} (icacls failed)`);
    restricted.add(key);
    return;
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new RemoteError("UNSAFE_FILE", `${dir} is not a directory`);
  if (ownUid() !== undefined && st.uid !== ownUid()) {
    throw new RemoteError("UNSAFE_FILE", `${dir} belongs to another user`);
  }
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

/** Atomically replaces `file` with `data`, mode 0600. */
export function writePrivate(file: string, data: string | Uint8Array): void {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`; // never *.json
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  try {
    renameRetry(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * The contents of `file`, or null if it does not exist. Refuses (like ssh) a symlink, anything but a regular file,
 * a file owned by another user, and one other users can read or write.
 */
export function readPrivate(file: string): Buffer | null {
  let fd: number;
  try {
    fd = fs.openSync(file, POSIX ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW : "r");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "EMLINK") throw new RemoteError("UNSAFE_FILE", `${file} is a symbolic link; refusing to read it`);
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new RemoteError("UNSAFE_FILE", `${file} is not a regular file`);
    if (POSIX && ownUid() !== undefined && st.uid !== ownUid()) throw new RemoteError("UNSAFE_FILE", `${file} belongs to another user`);
    if (POSIX && (st.mode & 0o077) !== 0) {
      throw new RemoteError("UNSAFE_FILE", `${file} can be read by other users; fix it with: chmod 600 '${file}'`);
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function readPrivateJson<T>(file: string): T | null {
  const raw = readPrivate(file);
  if (raw === null) return null;
  try {
    return JSON.parse(raw.toString("utf8")) as T;
  } catch {
    throw new RemoteError("UNSAFE_FILE", `${file} is corrupt; run \`clamux remote logout\` and log in again`);
  }
}

export function removePrivate(file: string): void {
  fs.rmSync(file, { force: true });
}
