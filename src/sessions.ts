import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ErrorCode } from "./errors.js";
import { renameRetry } from "./atomic.js";
import { childEnv } from "./env.js";
import { selfName } from "./identity.js";
import type { HostConfig } from "./host.js";
import {
  accountEnv, accountOfDir, defaultClaudeDir, newAccountDir, readAccounts, shareDefaults, writeAccounts, type Account,
} from "./accounts.js";
import { readConfig } from "./config.js";
import {
  EFFORTS, readFolded, readGroups, writeFolded, writeGroups, type ContextProfile, type Effort, type Group, type HandoffPolicy,
} from "./groups.js";
import { connect, readMessages, send, type Msg } from "./ipc.js";
import { keyToBytes } from "./keys.js";
import { HOME_DIR, RUN_DIR, SAVED_DIR, SETTINGS, STATUS_DIR, configFile, errorFile, screenFile, selfPath } from "./paths.js";
import { liveSessions, pidAlive, readRegistry, removeRunFiles } from "./registry.js";
import { parseAgent, readSaved, removeSaved, savedNames, updateSaved, writeSaved, type Agent } from "./saved.js";
import { readStatus, removeStatus, statusNames, writeStatus } from "./status.js";
import { codexHome, findCodexSession, updateCodexHooks } from "./codex.js";
import { findClaudeSession, isUuid } from "./transcript.js";

export { liveSessions } from "./registry.js";
export { parseAgent, type Agent } from "./saved.js";
export {
  EFFORTS, readFolded, readGroups, writeFolded, type ContextProfile, type Effort, type Group, type HandoffPolicy,
} from "./groups.js";
export { readConfig, writeConfig, type Config } from "./config.js";
export { accountEmail, defaultClaudeDir, readAccounts, type Account } from "./accounts.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Result = { ok: true } | { ok: false; error: string; code: ErrorCode };
export const fail = (code: ErrorCode, error: string): Result => ({ ok: false, code, error });

/** Default size of a detached session; attaching resizes it to the client's terminal. */
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;

export const validName = (n: string) => /^[A-Za-z0-9_-]{1,32}$/.test(n);

export function expandDir(dir: string): string {
  const d = dir.startsWith("~") ? path.join(os.homedir(), dir.slice(1)) : dir;
  return path.resolve(d);
}

/** A shell command that runs this clamux's CLI with `args` (parses in bash, cmd and PowerShell). */
function cliCommand(args: string): string {
  const cli = selfPath();
  const winPath = cli.replace(/\\/g, "/");
  const base = process.platform === "win32"
    ? `node ${winPath.includes(" ") ? `"${winPath}"` : winPath}`
    : `'${process.execPath.replace(/'/g, `'\\''`)}' '${cli.replace(/'/g, `'\\''`)}'`;
  return `${base} ${args}`;
}

export function hookCommand(event?: string): string {
  return cliCommand(event ? `hook ${event}` : "hook");
}

/** Lifecycle hooks plus the status line, as Claude Code settings. */
function baseSettings(): Record<string, unknown> {
  const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "SessionEnd"];
  const command = hookCommand();
  const hooks = Object.fromEntries(events.map((e) => [e, [{ hooks: [{ type: "command", command }] }]]));
  // Only clamux sessions get this status line: it comes with their --settings, the user's own settings are untouched.
  const statusLine = { type: "command", command: cliCommand("statusline"), padding: 0, refreshInterval: 15 };
  return { hooks, statusLine };
}

/**
 * Settings file handed to `claude --settings`; registers the status hooks for clamux sessions only.
 * The command must parse in every shell Claude Code may use for hooks (bash, cmd, PowerShell), so on
 * Windows it is a plain `node "path" hook` with forward slashes.
 */
export function writeSettings(): void {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify(baseSettings(), null, 2));
}

/**
 * The settings file a session runs with: the shared one, unless its group turns plugins off; then a file of its own
 * with the same hooks and status line plus those plugins disabled. Undefined means the shared file.
 */
export function writeSessionSettings(name: string, profile: ContextProfile | undefined): string | undefined {
  const file = path.join(RUN_DIR, "settings", `${name}.settings.json`);
  if (!profile?.disablePlugins?.length) {
    fs.rmSync(file, { force: true });
    return undefined;
  }
  const settings = baseSettings();
  settings.enabledPlugins = Object.fromEntries(profile.disablePlugins.map((p) => [p, false]));
  // In a folder of their own: RUN_DIR's *.json files are session registrations.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  return file;
}

export const agyHooksFile = () => path.join(os.homedir(), ".gemini", "config", "hooks.json");

/**
 * Merges clamux's lifecycle hooks into `~/.gemini/config/hooks.json` for Antigravity CLI (`agy`).
 * Sessions not started by clamux lack `CLAMUX_NAME` in their environment, so the hook is a no-op there.
 * Throws, without writing, if the file exists but cannot be parsed: rewriting it would drop the user's own hooks.
 */
export function writeAgyHooks(): void {
  const file = agyHooksFile();
  let root: Record<string, unknown> = {};
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (raw !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${file} is not valid JSON; fix it (or delete it) so clamux can add its status hooks`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${file} is not a JSON object; fix it (or delete it) so clamux can add its status hooks`);
    }
    root = parsed as Record<string, unknown>;
  }
  root.clamux = {
    SessionStart: [{ type: "command", command: hookCommand("SessionStart") }],
    PreInvocation: [{ type: "command", command: hookCommand("PreInvocation") }],
    PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand("PostToolUse") }] }],
    Stop: [{ type: "command", command: hookCommand("Stop") }],
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(root, null, 2));
}

export function removeAgyHooks(): boolean {
  const file = agyHooksFile();
  try {
    const root = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!("clamux" in root)) return false;
    delete root.clamux;
    if (Object.keys(root).length === 0) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, JSON.stringify(root, null, 2));
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts a detached host process for the session and waits until it is serving.
 * `dir` undefined means the current directory, or, with `sessionId`, the directory that conversation ran in.
 * `sessionId` continues an existing conversation (`claude --resume <uuid>` / `codex resume <uuid>` / `agy --conversation <id>`).
 * In a `group`, the group's defaults fill in whatever `dir`, `notify`, `agent`, `claudeArgs` and `account` leave out.
 * `account` runs the agent under another account (see `addAccount`); `""` means the default one.
 */
export async function createSession(
  name: string,
  dir: string | undefined,
  opts: {
    notify?: boolean; agent?: Agent | "gemini"; claudeArgs?: string[]; sessionId?: string; group?: string; account?: string;
  },
): Promise<Result> {
  if (!validName(name)) return fail("INVALID", "name may only contain letters, digits, - and _ (max 32 characters)");
  if (liveSessions().has(name)) return fail("EXISTS", `session '${name}' already exists`);
  if (readSaved(name)) return fail("EXISTS", `session '${name}' is saved; resume it, or forget it to reuse the name`);
  const group = opts.group || null;
  const groups = readGroups();
  if (group && !groups[group]) return fail("NOT_FOUND", `no group '${group}'`);
  const g: Group = (group && groups[group]) || {};
  const accounts = readAccounts();
  let agent: Agent;
  try {
    agent = parseAgent(opts.agent ?? g.agent ?? accounts[opts.account ?? g.account ?? ""]?.agent);
  } catch (e) {
    return fail("INVALID", e instanceof Error ? e.message : String(e));
  }
  const account = (opts.account ?? g.account ?? callerAccount(accounts, agent)) || null;
  if (account && !accounts[account]) return fail("NOT_FOUND", `no account '${account}' (clamux account ls)`);
  if (account && (accounts[account]?.agent ?? "claude") !== agent) return fail("INVALID", `account '${account}' is for a different agent`);

  const sessionId = opts.sessionId?.trim() || null;
  let transcriptPath: string | null = null;
  let sessionCwd: string | null = null;
  if (sessionId) {
    if (agent === "claude") {
      if (!isUuid(sessionId)) return fail("INVALID", `not a Claude session id (a UUID): ${sessionId}`);
      const configDir = account ? (accounts[account] as Account).dir : defaultClaudeDir();
      const found = findClaudeSession(sessionId, configDir);
      if (!found) return fail("NOT_FOUND", `no Claude conversation '${sessionId}' under ${path.join(configDir, "projects")}`);
      transcriptPath = found.transcriptPath;
      sessionCwd = found.cwd;
    } else if (agent === "codex") {
      if (!isUuid(sessionId)) return fail("INVALID", "expected a Codex session UUID");
      const found = findCodexSession(sessionId, account ? accounts[account]?.dir : undefined);
      if (!found) return fail("NOT_FOUND", `no local Codex conversation '${sessionId}'`);
      transcriptPath = found.transcriptPath;
      sessionCwd = found.cwd;
    } else if (!/^[\w-]+$/.test(sessionId)) {
      return fail("INVALID", `not a conversation id: ${sessionId}`);
    }
    const owner = savedNames().find((n) => readSaved(n)?.sessionId === sessionId);
    if (owner) return fail("EXISTS", `conversation ${sessionId} already belongs to session '${owner}'`);
  }

  const cwd = expandDir(dir ?? sessionCwd ?? g.dir ?? ".");
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return fail("INVALID", `not a directory: ${cwd}`);
  if (sessionCwd && path.resolve(sessionCwd) !== cwd) {
    return fail("INVALID", `conversation ${sessionId} belongs to ${sessionCwd}; leave the directory out or use that one`);
  }

  const claudeArgs = opts.claudeArgs ?? g.args ?? [];
  const notify = opts.notify ?? g.notify ?? false;
  const startArgs = sessionId
    ? resumeArgs(agent, claudeArgs, sessionId)
    : claudeArgs;
  // Saved before the host starts, so the first hook (which records the conversation id) finds it.
  writeSaved(name, { cwd, agent, claudeArgs, notify, sessionId, transcriptPath, group, account, savedAt: Date.now() / 1000 });
  const r = await startHost(name, cwd, agent, startArgs, notify, account);
  if (!r.ok) removeSaved(name);
  return r;
}

function resumeArgs(agent: Agent, args: string[], id: string): string[] {
  // Codex uses a subcommand and -c means config, not continue.
  if (agent === "codex") return ["resume", id, ...args];
  return [...withoutConversationArgs(args), agent === "agy" ? "--conversation" : "--resume", id];
}

/** Arguments that pick a conversation; a resume supplies its own. */
function withoutConversationArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--continue" || a === "-c") continue;
    if (a === "--resume" || a === "-r" || a === "--session-id" || a === "--conversation") {
      if (args[i + 1] && !args[i + 1]!.startsWith("-")) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

export type CloneResult = { ok: true; name: string; forked: boolean } | Extract<Result, { ok: false }>;

/** `<name>-clone`, or `<name>-clone-2`, `-3`... if taken; shortened to fit the name limit. */
function cloneName(name: string): string {
  const taken = (n: string) => liveSessions().has(n) || readSaved(n) !== null || readStatus(n) !== null;
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? "-clone" : `-clone-${i}`;
    const n = name.slice(0, 32 - suffix.length) + suffix;
    if (!taken(n)) return n;
  }
}

/**
 * Starts a new session that begins with everything the source session's conversation holds so far and then goes its
 * own way (`claude --resume <id> --fork-session`: a new conversation id, so neither one sees the other's messages).
 * The source can be in any state, running or not; it is only read, never interrupted, and the clone sees what its
 * transcript holds at that moment. It takes the source's directory, agent, arguments, notifications, group and
 * account, unless `group` / `account` say otherwise (`null` / `""`: none / the default login). A source that never
 * had a conversation gives a fresh session with the same settings (`forked: false`). agy cannot fork a conversation.
 */
export async function cloneSession(
  name: string, to?: string, opts: { group?: string | null; account?: string | null } = {},
): Promise<CloneResult> {
  type Fail = Extract<Result, { ok: false }>;
  const sv = readSaved(name);
  if (!sv) return fail("NOT_FOUND", `no session '${name}'`) as Fail;
  const agent: Agent = sv.agent ?? "claude";
  if (agent === "agy") {
    return fail("INVALID", `'${name}' is an agy session; agy has no way to fork a conversation, so it cannot be cloned`) as Fail;
  }
  const newName = to?.trim() || cloneName(name);
  if (!validName(newName)) return fail("INVALID", "name may only contain letters, digits, - and _ (max 32 characters)") as Fail;
  if (liveSessions().has(newName) || readSaved(newName) || readStatus(newName)) {
    return fail("EXISTS", `a session named '${newName}' already exists`) as Fail;
  }
  const group = opts.group === undefined ? sv.group ?? null : opts.group || null;
  if (group && !readGroups()[group]) return fail("NOT_FOUND", `no group '${group}'`) as Fail;
  const accounts = readAccounts();
  const account = opts.account === undefined ? sv.account ?? null : opts.account || null;
  if (account && !accounts[account]) return fail("NOT_FOUND", `no account '${account}' (clamux account ls)`) as Fail;
  if (!fs.existsSync(sv.cwd) || !fs.statSync(sv.cwd).isDirectory()) return fail("INVALID", `directory is gone: ${sv.cwd}`) as Fail;

  if (account && (accounts[account]?.agent ?? "claude") !== agent) return fail("INVALID", "account belongs to another agent") as Fail;
  if (agent === "codex" && account !== (sv.account ?? null)) return fail("INVALID", "Codex forks require the same account") as Fail;
  const sourceId = sv.sessionId;
  const transcript = sv.transcriptPath && fs.existsSync(sv.transcriptPath) ? sv.transcriptPath : null;
  const forked = Boolean(sourceId && transcript);
  if (forked && account !== (sv.account ?? null)) {
    // Another account keeps its conversations in its own config directory: give it a copy to fork from.
    const configDir = account ? (accounts[account] as Account).dir : defaultClaudeDir();
    const dest = path.join(configDir, "projects", path.basename(path.dirname(transcript as string)), path.basename(transcript as string));
    try {
      if (!fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(transcript as string, dest);
      }
    } catch (e) {
      return fail("INVALID", `could not copy the conversation to account ${account ?? "default"}: ${e instanceof Error ? e.message : String(e)}`) as Fail;
    }
  }
  let args = sv.claudeArgs;
  if (forked && sourceId) {
    args = agent === "codex"
      ? ["fork", sourceId, ...args]
      : [...withoutConversationArgs(args).filter((a) => a !== "--fork-session"), "--resume", sourceId, "--fork-session"];
  }
  // No conversation id yet: the fork gets a new one, which the clone's first hook records.
  writeSaved(newName, {
    cwd: sv.cwd, agent, claudeArgs: sv.claudeArgs, notify: sv.notify, sessionId: null, transcriptPath: null, group, account,
    savedAt: Date.now() / 1000,
  });
  const r = await startHost(newName, sv.cwd, agent, args, sv.notify, account);
  if (!r.ok) {
    removeSaved(newName);
    return r as Fail;
  }
  return { ok: true, name: newName, forked };
}

export type ResumeResult = { ok: true; resumed: boolean } | Extract<Result, { ok: false }>;

/**
 * Restarts a saved session that is not running (killed, or lost to a reboot or crash), continuing its
 * conversation. If no conversation was ever recorded, it starts fresh with the same settings.
 */
export async function resumeSession(name: string): Promise<ResumeResult> {
  const sv = readSaved(name);
  if (!sv) return fail("NOT_FOUND", `no saved session '${name}'`) as Extract<Result, { ok: false }>;
  if (liveSessions().has(name)) return fail("EXISTS", `session '${name}' is already running`) as Extract<Result, { ok: false }>;
  if (!fs.existsSync(sv.cwd) || !fs.statSync(sv.cwd).isDirectory()) {
    return fail("INVALID", `directory is gone: ${sv.cwd}`) as Extract<Result, { ok: false }>;
  }
  const agent: Agent = sv.agent ?? "claude";
  // Transcripts exist once a prompt was sent; resuming an empty session errors out.
  const resumable = sv.sessionId !== null && sv.transcriptPath !== null && fs.existsSync(sv.transcriptPath);
  const args = resumable ? resumeArgs(agent, sv.claudeArgs, sv.sessionId as string) : sv.claudeArgs;
  const r = await startHost(name, sv.cwd, agent, args, sv.notify, sv.account ?? null);
  return r.ok ? { ok: true, resumed: resumable } : (r as Extract<Result, { ok: false }>);
}

/** Deletes everything clamux keeps about a session that is not running, including its saved record. */
export function forgetSession(name: string): Result {
  if (liveSessions().has(name)) return fail("BUSY", `'${name}' is running; kill it first`);
  const known = readSaved(name) !== null || readStatus(name) !== null;
  if (!known) return fail("NOT_FOUND", `no session '${name}'`);
  removeSaved(name);
  removeStatus(name);
  removeRunFiles(name);
  return { ok: true };
}

/** Sessions (saved records) in each group. */
export function groupMembers(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const n of savedNames()) {
    const g = readSaved(n)?.group;
    if (g) out.set(g, [...(out.get(g) ?? []), n]);
  }
  return out;
}

/**
 * Creates a group, or changes the defaults of an existing one: fields that are passed replace the old ones,
 * and `null` removes one. Existing sessions keep the settings they were started with.
 */
export function setGroup(
  name: string,
  fields: {
    dir?: string | null; notify?: boolean | null; agent?: Agent | "gemini" | null; args?: string[] | null; account?: string | null;
    effort?: string | null; handoff?: HandoffPolicy | null; profile?: ContextProfile | null;
  },
): Result {
  if (!validName(name)) return fail("INVALID", "group name may only contain letters, digits, - and _ (max 32 characters)");
  const groups = readGroups();
  const g: Group = { ...groups[name] };
  if (fields.dir !== undefined) {
    if (fields.dir === null || fields.dir === "") delete g.dir;
    else {
      const d = expandDir(fields.dir);
      if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return fail("INVALID", `not a directory: ${d}`);
      g.dir = d;
    }
  }
  if (fields.notify !== undefined) {
    if (fields.notify === null) delete g.notify;
    else g.notify = fields.notify;
  }
  if (fields.agent !== undefined) {
    if (fields.agent === null) delete g.agent;
    else {
      try {
        g.agent = parseAgent(fields.agent);
      } catch (e) {
        return fail("INVALID", e instanceof Error ? e.message : String(e));
      }
    }
  }
  if (fields.args !== undefined) {
    if (fields.args === null || fields.args.length === 0) delete g.args;
    else g.args = fields.args;
  }
  if (fields.account !== undefined) {
    if (!fields.account) delete g.account;
    else if (!readAccounts()[fields.account]) return fail("NOT_FOUND", `no account '${fields.account}' (clamux account ls)`);
    else g.account = fields.account;
  }
  if (g.account) {
    const agent = readAccounts()[g.account]?.agent ?? "claude";
    if (g.agent && g.agent !== agent) return fail("INVALID", "group account belongs to another agent");
    if (agent !== "claude") g.agent = agent;
  }
  if (fields.effort !== undefined) {
    if (!fields.effort) delete g.effort;
    else if (!EFFORTS.includes(fields.effort as Effort)) return fail("INVALID", `effort must be one of ${EFFORTS.join(", ")}`);
    else g.effort = fields.effort as Effort;
  }
  if (fields.handoff !== undefined) {
    if (fields.handoff === null) delete g.handoff;
    else {
      const h = { ...g.handoff, ...fields.handoff };
      if (h.at !== undefined && (!Number.isFinite(h.at) || h.at < 20_000)) return fail("INVALID", "handoff threshold must be at least 20000 tokens");
      if (h.mode !== undefined && !["suggest", "auto", "off"].includes(h.mode)) return fail("INVALID", "handoff mode must be suggest, auto or off");
      for (const k of Object.keys(h) as Array<keyof HandoffPolicy>) if (h[k] === undefined || h[k] === null || h[k] === "") delete h[k];
      if (Object.keys(h).length) g.handoff = h; else delete g.handoff;
    }
  }
  if (fields.profile !== undefined) {
    if (fields.profile === null) delete g.profile;
    else {
      const p: ContextProfile = { ...g.profile, ...fields.profile };
      if (p.mcp === undefined) delete p.mcp;
      if (!p.disablePlugins?.length) delete p.disablePlugins;
      if (Object.keys(p).length) g.profile = p; else delete g.profile;
    }
  }
  writeGroups({ ...groups, [name]: g });
  return { ok: true };
}

/**
 * The account of the clamux session this call comes from (an agent delegating through MCP, or a script it
 * runs): CLAMUX_NAME is set by every session host and inherited by everything the agent starts. A session
 * created from there runs under the same account unless told otherwise. Undefined outside a session.
 */
function callerAccount(accounts: Record<string, Account>, agent: Agent): string | undefined {
  const caller = selfName();
  const acct = caller ? readSaved(caller)?.account : undefined;
  return acct && accounts[acct] && (accounts[acct]?.agent ?? "claude") === agent ? acct : undefined;
}

/** Deletes a group. Its sessions are not touched, except that they no longer belong to a group. */
export function removeGroup(name: string): Result {
  const groups = readGroups();
  if (!groups[name]) return fail("NOT_FOUND", `no group '${name}'`);
  for (const n of groupMembers().get(name) ?? []) updateSaved(n, { group: null });
  delete groups[name];
  writeGroups(groups);
  writeFolded(readFolded()); // drops the deleted group, so a new group with its name starts unfolded
  return { ok: true };
}

/** Puts a session in a group, or takes it out of its group with `null`. */
export function moveSession(name: string, group: string | null): Result {
  if (!readSaved(name)) return fail("NOT_FOUND", `no saved session '${name}'`);
  if (group && !readGroups()[group]) return fail("NOT_FOUND", `no group '${group}'`);
  updateSaved(name, { group });
  return { ok: true };
}

/** Sessions (saved records) that run under each account. */
export function accountMembers(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const n of savedNames()) {
    const a = readSaved(n)?.account;
    if (a) out.set(a, [...(out.get(a) ?? []), n]);
  }
  return out;
}

/**
 * Registers a Claude Code account: a config directory of its own (`dir`, or a new one under ~/.clamux/accounts),
 * where it keeps its login, state and conversations. Unless `share` is false, a new directory gets links to the
 * default account's settings, CLAUDE.md, skills, agents, commands and plugins, and a copy of its MCP servers.
 * Logging in happens the first time Claude Code runs in it (`clamux account login`).
 */
export function addAccount(name: string, opts: { dir?: string; share?: boolean; agent?: Agent | "gemini" } = {}): { ok: true; dir: string; shared: string[] } | Extract<Result, { ok: false }> {
  const no = (code: ErrorCode, msg: string) => fail(code, msg) as Extract<Result, { ok: false }>;
  if (!validName(name)) return no("INVALID", "account name may only contain letters, digits, - and _ (max 32 characters)");
  const accounts = readAccounts();
  if (accounts[name]) return no("EXISTS", `account '${name}' already exists`);
  let agent: Agent;
  try { agent = parseAgent(opts.agent); } catch { return no("INVALID", "unknown account agent"); }
  if (name === "default") return no("INVALID", "default is reserved for the normal login");
  const dir = opts.dir ? expandDir(opts.dir) : newAccountDir(name);
  if (path.resolve(dir) === path.resolve(codexHome()) || Object.values(accounts).some(a => path.resolve(a.dir) === dir)) {
    return no("INVALID", "account directory is already in use");
  }
  if (path.resolve(dir) === path.resolve(defaultClaudeDir())) return no("INVALID", `${dir} is the default account; sessions use it without one`);
  const existed = fs.existsSync(dir);
  if (existed && !fs.statSync(dir).isDirectory()) return no("INVALID", `not a directory: ${dir}`);
  fs.mkdirSync(dir, { recursive: true });
  // An existing directory is an account already set up: leave its contents alone.
  const shared = agent !== "claude" || opts.share === false || existed ? [] : shareDefaults(dir);
  writeAccounts({ ...accounts, [name]: { dir, agent } });
  return { ok: true, dir, shared };
}

/** Unregisters an account. Its directory (login, conversations) stays on disk. Refused while sessions use it. */
export function removeAccount(name: string): Result {
  const accounts = readAccounts();
  if (!accounts[name]) return fail("NOT_FOUND", `no account '${name}'`);
  const users = accountMembers().get(name) ?? [];
  if (users.length) return fail("BUSY", `sessions use account '${name}': ${users.join(", ")}; forget them first`);
  const groups = readGroups();
  for (const g of Object.values(groups)) if (g.account === name) delete g.account;
  writeGroups(groups);
  delete accounts[name];
  writeAccounts(accounts);
  return { ok: true };
}

/** Removes status entries of sessions that are neither running nor saved. Returns their names. */
export function cleanStale(): string[] {
  const live = liveSessions();
  const saved = new Set(savedNames());
  const stale = statusNames().filter((n) => !live.has(n) && !saved.has(n));
  stale.forEach(removeStatus);
  return stale;
}

/** Explicit Codex approval choices take precedence over the global default. */
/**
 * The environment of a session host. A Claude session without an account runs on the default login: a
 * `CLAUDE_CONFIG_DIR` inherited from a session on an account (an agent there creating it) would put it on that
 * account instead, so it is dropped; one the user set themselves is kept.
 */
function sessionEnv(agent: Agent, accountDir: string | undefined, vars: Record<string, string>): Record<string, string> {
  if (accountDir) return childEnv({ ...vars, ...accountEnv(agent, accountDir) });
  const env = childEnv(vars);
  if (agent === "claude" && env.CLAUDE_CONFIG_DIR && accountOfDir(env.CLAUDE_CONFIG_DIR)) delete env.CLAUDE_CONFIG_DIR;
  return env;
}

function skipPermissionPrompts(agent: Agent, args: string[]): string[] {
  if (agent !== "codex") {
    const flag = "--dangerously-skip-permissions";
    return args.includes(flag) ? args : [flag, ...args];
  }
  const approvalFlags = ["--ask-for-approval", "--approve-for-me", "--not-so-yolo",
    "--dangerously-bypass-approvals-and-sandbox", "--yolo", "--full-auto"];
  if (args.some(arg => arg.startsWith("-a") || approvalFlags.some(f => arg === f || arg.startsWith(f + "=")))) return args;
  // Keep the subcommand and its conversation id together on resume and fork.
  const at = args[0] === "resume" || args[0] === "fork" ? 2 : 0;
  return [...args.slice(0, at), "--ask-for-approval", "never", ...args.slice(at)];
}

async function startHost(
  name: string, cwd: string, agent: Agent, claudeArgs: string[], notify: boolean, account: string | null,
): Promise<Result> {
  const profile = account ? readAccounts()[account] : undefined;
  if (profile && (profile.agent ?? "claude") !== agent) return fail("INVALID", "account belongs to another agent");
  const accountDir = profile?.dir;
  if (account && !accountDir) return fail("NOT_FOUND", `account '${account}' no longer exists (clamux account ls)`);
  let settings: string | undefined;
  if (agent !== "claude") {
    try {
      if (agent === "codex") updateCodexHooks(hookCommand("codex"), false, accountDir);
      else writeAgyHooks();
    } catch (e) {
      return fail("HOST_FAILED", e instanceof Error ? e.message : String(e));
    }
  } else {
    writeSettings();
    // The group's effort and context profile apply at every start, so changing the group changes resumed sessions too.
    const sv = readSaved(name);
    const g = sv?.group ? readGroups()[sv.group] : undefined;
    settings = writeSessionSettings(name, g?.profile);
    const extra: string[] = [];
    if (g?.effort && !claudeArgs.includes("--effort")) extra.push("--effort", g.effort);
    if (g?.profile?.mcp && !claudeArgs.includes("--mcp-config")) {
      const { writeMcpConfig } = await import("./usage/profile.js");
      const file = writeMcpConfig(name, g.profile.mcp, accountDir ?? defaultClaudeDir(), cwd);
      extra.push("--strict-mcp-config", "--mcp-config", file);
    }
    claudeArgs = [...extra, ...claudeArgs];
  }
  // Applied at every start, not stored with the session, so turning it off also affects resumed sessions.
  if (readConfig().skipPermissions === true) claudeArgs = skipPermissionPrompts(agent, claudeArgs);
  removeStatus(name);
  removeRunFiles(name);
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const cfg: HostConfig = { cwd, agent, claudeArgs, cols: DEFAULT_COLS, rows: DEFAULT_ROWS, ...(settings ? { settings } : {}) };
  fs.writeFileSync(configFile(name), JSON.stringify(cfg));

  const host = spawn(process.execPath, [selfPath(), "host", name], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd,
    // Account settings are scoped to this host and its agent.
    env: sessionEnv(agent, accountDir, { CLAMUX_NAME: name, CLAMUX_ID: crypto.randomBytes(6).toString("hex"), CLAMUX_NOTIFY: notify ? "1" : "0" }),
  });
  let hostExited = false;
  host.on("exit", () => (hostExited = true));
  host.on("error", () => (hostExited = true));
  host.unref();

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (readRegistry(name)) {
      if (!readStatus(name)) writeStatus(name, { state: "starting", agent, cwd, tool: null });
      return { ok: true };
    }
    if (hostExited) break;
    await sleep(50);
  }
  let reason = "session host did not start";
  try {
    reason = fs.readFileSync(errorFile(name), "utf8");
  } catch {
    // keep the generic message
  }
  removeRunFiles(name);
  return fail("HOST_FAILED", reason);
}

/** Plain text of the session's visible screen (refreshed by the host a few times per second). */
export function capturePane(name: string): string {
  try {
    return fs.readFileSync(screenFile(name), "utf8");
  } catch {
    return "";
  }
}

/** The session's screen right now, asked of the host directly (`capturePane` can trail by ~120ms). */
export async function fetchScreen(name: string): Promise<{ ok: true; text: string } | Extract<Result, { ok: false }>> {
  const info = readRegistry(name);
  if (!info || !pidAlive(info.pid)) return fail("NOT_FOUND", `no live session '${name}'`) as Extract<Result, { ok: false }>;
  try {
    const sock = await connect(info.endpoint);
    return await new Promise((resolve) => {
      const timer = setTimeout(() => { sock.destroy(); resolve(fail("HOST_FAILED", "session host did not answer") as Extract<Result, { ok: false }>); }, 2000);
      readMessages(sock, (m) => {
        if (m.t !== "screen") return;
        clearTimeout(timer);
        sock.destroy();
        resolve({ ok: true, text: String(m.d ?? "") });
      });
      send(sock, { t: "screen" });
    });
  } catch (e) {
    return fail("HOST_FAILED", e instanceof Error ? e.message : String(e)) as Extract<Result, { ok: false }>;
  }
}

async function sendFrames(name: string, frames: Array<{ d: string; delayMs?: number }>): Promise<Result> {
  const info = readRegistry(name);
  if (!info || !pidAlive(info.pid)) return fail("NOT_FOUND", `no live session '${name}'`);
  try {
    const sock = await connect(info.endpoint);
    for (const f of frames) {
      if (f.delayMs) await sleep(f.delayMs);
      send(sock, { t: "input", d: f.d });
    }
    await new Promise<void>((resolve) => sock.end(resolve));
    return { ok: true };
  } catch (e) {
    return fail("HOST_FAILED", e instanceof Error ? e.message : String(e));
  }
}

/** A connection that types into the session as keys arrive, in order (one socket, not one per key). */
export async function openInput(
  name: string,
): Promise<{ ok: true; write: (d: string) => void; paste: (d: string) => void; close: () => void } | Extract<Result, { ok: false }>> {
  const info = readRegistry(name);
  if (!info || !pidAlive(info.pid)) return fail("NOT_FOUND", `no live session '${name}'`) as Extract<Result, { ok: false }>;
  try {
    const sock = await connect(info.endpoint);
    sock.on("error", () => {}); // the session ending mid-way is reported by the dashboard's own polling
    // Hosts from before 0.9 do not know "paste"; for them it is sent as a terminal would send it.
    let canPaste = false;
    readMessages(sock, (m) => { if (m.t === "pong") canPaste = m.paste === true; });
    send(sock, { t: "ping" });
    const write = (d: string) => { if (!sock.destroyed) send(sock, { t: "input", d }); };
    return {
      ok: true,
      write,
      paste: (d) => {
        if (sock.destroyed) return;
        if (canPaste) send(sock, { t: "paste", d });
        else write(`\x1b[200~${d}\x1b[201~`);
      },
      close: () => sock.end(),
    };
  } catch (e) {
    return fail("HOST_FAILED", e instanceof Error ? e.message : String(e)) as Extract<Result, { ok: false }>;
  }
}

/**
 * Renames a session, running or not. A running one keeps running: its host moves its files to the new name, and
 * its hooks find the new name through the id the host was started with. Hosts started before 0.9 have no id, so
 * those have to be restarted (kill + resume) first.
 */
export async function renameSession(name: string, to: string): Promise<Result> {
  if (!validName(to)) return fail("INVALID", "name: letters, digits, - and _ only (max 32 characters)");
  if (to === name) return { ok: true };
  const live = liveSessions();
  if (!live.has(name) && !readSaved(name) && !readStatus(name)) return fail("NOT_FOUND", `no session '${name}'`);
  if (live.has(to) || readSaved(to) || readStatus(to)) return fail("EXISTS", `a session named '${to}' already exists`);
  if (live.has(name)) {
    const info = readRegistry(name);
    if (!info) return fail("NOT_FOUND", `no session '${name}'`);
    let sock: net.Socket;
    try {
      sock = await connect(info.endpoint);
    } catch (e) {
      return fail("HOST_FAILED", e instanceof Error ? e.message : String(e));
    }
    try {
      const reply = (t: string) => new Promise<Msg | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 5000);
        readMessages(sock, (m) => { if (m.t === t) { clearTimeout(timer); resolve(m); } });
        sock.on("close", () => resolve(null));
      });
      sock.on("error", () => {});
      const pong = reply("pong");
      send(sock, { t: "ping" });
      if ((await pong)?.rename !== true) {
        return fail("INVALID", `'${name}' was started by an older clamux and cannot be renamed while running; kill it, rename it, then resume it`);
      }
      const done = reply("renamed");
      send(sock, { t: "rename", to });
      const r = await done;
      if (!r) return fail("HOST_FAILED", `the session host did not confirm the rename`);
      if (r.ok !== true) return fail("HOST_FAILED", String(r.error ?? "rename failed"));
    } finally {
      sock.destroy();
    }
  }
  for (const dir of [STATUS_DIR, SAVED_DIR]) {
    try {
      renameRetry(path.join(dir, `${name}.json`), path.join(dir, `${to}.json`));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return fail("INVALID", e instanceof Error ? e.message : String(e));
    }
  }
  return { ok: true };
}

/** Pastes text into the session (e.g. a file dropped on the dashboard) without submitting it. */
export async function pasteInto(name: string, text: string): Promise<Result> {
  const r = await openInput(name);
  if (!r.ok) return r;
  await new Promise((res) => setTimeout(res, 100)); // let the host answer the ping
  r.paste(text);
  await new Promise((res) => setTimeout(res, 50));
  r.close();
  return { ok: true };
}

/**
 * Types a prompt into the session and submits it. The host pastes it (bracketed paste) and presses Enter once the
 * app has drawn it; this fails, without submitting anything, if the text never showed up.
 */
export async function sendPrompt(name: string, text: string): Promise<Result> {
  const info = readRegistry(name);
  if (!info || !pidAlive(info.pid)) return fail("NOT_FOUND", `no live session '${name}'`);
  let sock: net.Socket;
  try {
    sock = await connect(info.endpoint);
  } catch (e) {
    return fail("HOST_FAILED", e instanceof Error ? e.message : String(e));
  }
  const waiting = new Map<string, (m: Msg | null) => void>();
  readMessages(sock, (m) => waiting.get(m.t)?.(m));
  sock.on("close", () => waiting.forEach((done) => done(null)));
  sock.on("error", () => {});
  const reply = (t: string, ms: number) => new Promise<Msg | null>((resolve) => {
    const timer = setTimeout(() => done(null), ms);
    const done = (m: Msg | null) => { clearTimeout(timer); waiting.delete(t); resolve(m); };
    waiting.set(t, done);
  });
  try {
    const pong = reply("pong", 2000);
    send(sock, { t: "ping" });
    if (!(await pong)?.prompt) {
      // A host started by an older clamux: type the text, then Enter in a separate write.
      send(sock, { t: "input", d: text });
      await sleep(300);
      send(sock, { t: "input", d: "\r" });
      return { ok: true };
    }
    const done = reply("prompted", 60_000);
    send(sock, { t: "prompt", d: text });
    const r = await done;
    if (!r) return fail("HOST_FAILED", "the session host did not confirm the prompt");
    return r.ok ? { ok: true } : fail("HOST_FAILED", String(r.error));
  } finally {
    if (!sock.destroyed) await new Promise<void>((resolve) => { sock.once("close", resolve); sock.end(resolve); });
  }
}

/** Sends raw key names (e.g. "Enter", "Down", "C-c") or literal text. */
export function pressKeys(name: string, keys: string[]): Promise<Result> {
  return sendFrames(name, keys.map((k) => ({ d: keyToBytes(k) })));
}

export async function killSession(name: string): Promise<Result> {
  const info = readRegistry(name);
  if (!info || !pidAlive(info.pid)) return fail("NOT_FOUND", `no live session '${name}'`);
  try {
    const sock = await connect(info.endpoint, 1000);
    send(sock, { t: "kill" });
    sock.end();
  } catch {
    // fall through to the hard kill
  }
  for (let i = 0; i < 40 && pidAlive(info.pid); i++) await sleep(50);
  if (pidAlive(info.pid)) {
    try {
      process.kill(info.pid);
    } catch {
      // already gone
    }
  }
  removeRunFiles(name, info.endpoint);
  writeStatus(name, { state: "ended", tool: null });
  return { ok: true };
}
