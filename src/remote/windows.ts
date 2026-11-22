/**
 * Windows helpers for `clamux remote`. System tools are always run by absolute path under %SystemRoot%\System32:
 * Windows may search the current directory before PATH, so a bare `icacls` could run an `icacls.exe` planted in a
 * cloned repository. Everything here takes its runner as a parameter so the argv can be tested on macOS/Linux.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

export type Runner = (file: string, args: string[]) => { status: number | null; stdout: string };

export const defaultRunner: Runner = (file, args) => {
  const r = spawnSync(file, args, { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return { status: r.status, stdout: r.stdout ?? "" };
};

/** `%SystemRoot%\System32\<exe>`, with win32 path rules whatever the host platform (for tests). */
export function system32(exe: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot || "C:\\Windows", "System32", exe);
}

const SID = /^S-1-5-[0-9-]+$/;

/** The current user's SID, from `whoami /user /fo csv /nh` ("DOMAIN\user","S-1-5-21-..."), or null. */
export function currentUserSid(run: Runner = defaultRunner, env: NodeJS.ProcessEnv = process.env): string | null {
  const r = run(system32("whoami.exe", env), ["/user", "/fo", "csv", "/nh"]);
  if (r.status !== 0) return null;
  const sid = /"(S-1-5-[0-9-]+)"\s*$/m.exec(r.stdout)?.[1];
  return sid && SID.test(sid) ? sid : null;
}

/**
 * The icacls call that leaves `dir` to the current user only: inherited entries removed (/inheritance:r), full
 * control granted to the user's SID (`*S-1-5-...`) and inherited by what is created inside ((OI)(CI)). Without a
 * SID, falls back to DOMAIN\user. Null if the user cannot be determined.
 */
export function icaclsArgv(dir: string, run: Runner = defaultRunner, env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } | null {
  const sid = currentUserSid(run, env);
  const who = sid ? `*${sid}` : env.USERDOMAIN && env.USERNAME ? `${env.USERDOMAIN}\\${env.USERNAME}` : null;
  if (!who) return null;
  return { file: system32("icacls.exe", env), args: [dir, "/inheritance:r", "/grant:r", `${who}:(OI)(CI)F`] };
}

/** Applies `icaclsArgv`; false if it could not (no user, or icacls failed). */
export function restrictDir(dir: string, run: Runner = defaultRunner, env: NodeJS.ProcessEnv = process.env): boolean {
  const cmd = icaclsArgv(dir, run, env);
  return cmd !== null && run(cmd.file, cmd.args).status === 0;
}
