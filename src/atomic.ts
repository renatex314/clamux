import fs from "node:fs";

// On Windows a rename over a file that another process has open (a reader, an antivirus scan, the hook writing the
// same status) fails for a moment with EPERM, EACCES or EBUSY. These are retried; anything else fails at once.
const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Waits between attempts: 10 attempts, about 1 s in all. */
const DELAYS_MS = [10, 20, 40, 60, 80, 100, 140, 180, 220];

const pause = new Int32Array(new SharedArrayBuffer(4));
/** Blocks the thread: callers are synchronous, and `clamux hook` must not leave work behind on exit. */
function sleepSync(ms: number): void {
  Atomics.wait(pause, 0, 0, ms);
}

/** `fs.renameSync`, retried with a short backoff while the error looks like a sharing violation. */
export function renameRetry(from: string, to: string, delays: readonly number[] = DELAYS_MS): void {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const delay = delays[i];
      if (!code || !TRANSIENT.has(code) || delay === undefined) throw e;
      sleepSync(delay);
    }
  }
}

export interface AtomicOptions {
  /** File mode for the new file. */
  mode?: number;
  /** Temp file name; default `<file>.<pid>.tmp` (never `*.json`, so listings never see it). */
  tmp?: string;
  /** Waits between rename attempts (default about 1 s in all); `[]` tries once. */
  delays?: readonly number[];
}

/**
 * Replaces `file` with `data` atomically: writes a temp file next to it, then renames it over (with
 * `renameRetry`). The temp file is removed when the write or the rename fails.
 */
export function writeAtomic(file: string, data: string | Uint8Array, opts: AtomicOptions = {}): void {
  const tmp = opts.tmp ?? `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data, opts.mode === undefined ? undefined : { mode: opts.mode });
    renameRetry(tmp, file, opts.delays);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // the original error matters more
    }
    throw e;
  }
}
