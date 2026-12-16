import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface RunResult { code: number; out: string; ms: number; timedOut: boolean }

/** Runs a program (or a shell command with `shell`), collecting stdout and stderr together. */
export function run(
  cmd: string, args: string[], opts: { cwd: string; shell?: boolean; timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv } = { cwd: "." },
): Promise<RunResult> {
  const start = Date.now();
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, shell: opts.shell, env: opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    let out = "";
    let timedOut = false;
    const keep = (b: Buffer) => { out += b.toString("utf8"); if (out.length > 400_000) out = out.slice(-200_000); };
    p.stdout.on("data", keep);
    p.stderr.on("data", keep);
    const timer = opts.timeoutMs ? setTimeout(() => {
      timedOut = true;
      try { process.kill(-p.pid!, "SIGKILL"); } catch { p.kill("SIGKILL"); }
    }, opts.timeoutMs) : null;
    p.on("error", (e) => { out += String(e); });
    p.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, out, ms: Date.now() - start, timedOut });
    });
    p.stdin.end(opts.input ?? "");
  });
}

export class GitError extends Error {}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await run("git", args, { cwd });
  if (r.code !== 0) throw new GitError(`git ${args.join(" ")}: ${r.out.trim()}`);
  return r.out;
}

const tryGit = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).code === 0;

export async function isRepo(dir: string): Promise<boolean> {
  return tryGit(dir, "rev-parse", "--git-dir");
}

export async function currentBranch(dir: string): Promise<string | null> {
  const r = await run("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: dir });
  return r.code === 0 ? r.out.trim() : null;
}

/** Creates (or reuses) the task's worktree on its branch, starting from `baseCommit`. */
export async function ensureWorktree(project: string, dir: string, branch: string, baseCommit: string): Promise<void> {
  if (fs.existsSync(path.join(dir, ".git"))) return;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await run("git", ["worktree", "prune"], { cwd: project });
  if (await tryGit(project, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)) await git(project, "worktree", "add", dir, branch);
  else await git(project, "worktree", "add", "-b", branch, dir, baseCommit);
}

const AUTHOR = { GIT_AUTHOR_NAME: "clamux pipeline", GIT_COMMITTER_NAME: "clamux pipeline", GIT_AUTHOR_EMAIL: "pipeline@clamux.local", GIT_COMMITTER_EMAIL: "pipeline@clamux.local" };

/** Commits everything the agents changed in the worktree. Returns the new commit, or null if nothing changed. */
export async function commitAll(dir: string, message: string): Promise<string | null> {
  await git(dir, "add", "-A");
  if (await tryGit(dir, "diff", "--cached", "--quiet")) return null;
  // Your own name and email when git has them; the pipeline's otherwise.
  const hasUser = (await run("git", ["config", "user.email"], { cwd: dir })).code === 0;
  const r = await run("git", ["commit", "-q", "--no-verify", "-m", message], { cwd: dir, env: hasUser ? process.env : { ...process.env, ...AUTHOR } });
  if (r.code !== 0) throw new GitError(`git commit: ${r.out.trim()}`);
  return (await git(dir, "rev-parse", "HEAD")).trim();
}

export interface FileChange { file: string; add: number; del: number }

/** Files changed on the branch since it left the base. */
export async function changes(dir: string, baseCommit: string): Promise<FileChange[]> {
  const out = await git(dir, "diff", "--numstat", `${baseCommit}...HEAD`);
  return out.split("\n").filter(Boolean).map((l) => {
    const [a, d, ...f] = l.split("\t");
    return { file: f.join("\t"), add: a === "-" ? 0 : Number(a), del: d === "-" ? 0 : Number(d) };
  });
}

export async function diffText(dir: string, baseCommit: string): Promise<string> {
  return git(dir, "diff", "--no-color", `${baseCommit}...HEAD`);
}

/** A glob ("src/**", "*.md", "docs/*.txt") as a regular expression over repository paths. */
export function globToRe(glob: string): RegExp {
  let re = "";
  const g = glob.replace(/^\.\//, "").replace(/\/$/, "/**");
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*" && g[i + 1] === "*") { re += g[i + 2] === "/" ? "(?:.*/)?" : ".*"; i += g[i + 2] === "/" ? 2 : 1; }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // A plain directory name covers what is inside it.
  return new RegExp(`^${re}(?:/.*)?$`);
}

const DEPENDENCY = /(^|\/)(package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock))$/;
const SECRET = /(^|\/)(\.env(\..*)?|.*\.pem|id_rsa.*|.*\.key)$/;

/** Flags worth a look before approving: files outside the allowed paths, dependency changes, possible secrets. */
export function scopeFlags(files: FileChange[], allowed: string[]): string[] {
  const flags: string[] = [];
  const res = allowed.map(globToRe);
  if (res.length) for (const f of files) if (!res.some((r) => r.test(f.file))) flags.push(`${f.file} is outside the allowed paths`);
  for (const f of files) if (DEPENDENCY.test(f.file)) flags.push(`${f.file}: dependency change`);
  for (const f of files) if (SECRET.test(f.file)) flags.push(`${f.file}: may hold a secret`);
  return flags;
}

/**
 * Brings the base branch up to the task's branch without touching your working copy beyond a fast-forward:
 * if the base is checked out in the project, `git merge --ff-only` there (refused when it would overwrite your
 * uncommitted changes); otherwise the branch ref is moved. When the base has moved on, the task's branch is
 * rebased onto it first (in the worktree); a conflict stops and leaves both as they were.
 */
export async function mergeInto(project: string, worktree: string, branch: string, base: string): Promise<string> {
  const baseHead = (await git(project, "rev-parse", base)).trim();
  if (!(await tryGit(project, "merge-base", "--is-ancestor", baseHead, branch))) {
    const r = await run("git", ["rebase", "-q", baseHead], { cwd: worktree, env: { ...process.env, GIT_EDITOR: "true" } });
    if (r.code !== 0) {
      await run("git", ["rebase", "--abort"], { cwd: worktree });
      throw new GitError(`${base} has moved on and ${branch} does not rebase onto it cleanly:\n${r.out.trim().split("\n").slice(-6).join("\n")}`);
    }
  }
  const head = (await git(worktree, "rev-parse", "HEAD")).trim();
  if ((await currentBranch(project)) === base) await git(project, "merge", "--ff-only", "-q", head);
  else await git(project, "update-ref", `refs/heads/${base}`, head, baseHead);
  return head;
}

/** Removes the task's worktree and, if asked, its branch. */
export async function removeWorktree(project: string, dir: string, branch: string | undefined, deleteBranch: boolean): Promise<void> {
  if (fs.existsSync(dir)) {
    const r = await run("git", ["worktree", "remove", "--force", dir], { cwd: project });
    // On Windows a session killed a moment ago (a task stopped with its session kept) can still hold the folder.
    if (r.code !== 0) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  await run("git", ["worktree", "prune"], { cwd: project });
  if (deleteBranch && branch) await run("git", ["branch", "-D", branch], { cwd: project });
}
