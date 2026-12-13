import { ClamuxError } from "./errors.js";
import { markSeen, readStatus, snapshot, type DisplayState, type Row } from "./status.js";
import { delegating } from "./delegation.js";
import { attachSession } from "./attach.js";
import { lastAnswer } from "./transcript.js";
import {
  accountEmail, accountMembers, addAccount, capturePane, cleanStale, createSession, fetchScreen, forgetSession,
  cloneSession, groupMembers, killSession, liveSessions, moveSession, pressKeys, readAccounts, readGroups, removeAccount, removeGroup, renameSession,
  resumeSession, sendPrompt, setGroup, type Agent, type ContextProfile, type Group, type HandoffPolicy, type Result,
} from "./sessions.js";
import type { Report } from "./usage/report.js";

/** A snapshot of one session. */
export type Session = Row;
export type SessionState = DisplayState;
export type { Agent, ContextProfile, Group, HandoffPolicy, Report };

/** Which part of the usage history a report covers. */
export interface UsageOptions {
  /** Ask agy for current per-model quotas. */
  agyQuota?: boolean;
  /** Days back from today (1 = today only, the default). */
  days?: number;
  /** Only this account's conversations ("default" for the default login). */
  account?: string;
  /** Only conversations of this group's sessions. */
  group?: string;
}

/** A group and the sessions in it. */
export interface GroupInfo extends Group {
  name: string;
  sessions: string[];
}

/** Changes to a group's defaults: a field that is passed replaces the old value, `null` removes it. */
export interface GroupSettings {
  dir?: string | null;
  notify?: boolean | null;
  agent?: Agent | "gemini" | null;
  args?: string[] | null;
  account?: string | null;
  /** Reasoning effort for Claude Code sessions: low, medium, high, xhigh or max. */
  effort?: string | null;
  /** When to hand long conversations over to fresh ones (merged into the current policy). */
  handoff?: HandoffPolicy | null;
  /** Which MCP servers and plugins the sessions load (merged into the current profile). */
  profile?: ContextProfile | null;
}

/** A named login. Legacy Claude accounts omit the agent field. */
export interface AccountInfo {
  name: string;
  agent?: Agent;
  /** Agent configuration directory. */
  dir: string;
  /** Who it is logged in as, or null if it has not logged in yet. */
  email: string | null;
  /** Saved sessions that run under it. */
  sessions: string[];
}

export interface CreateOptions {
  /** Directory the session starts in. Default: the current working directory (with `sessionId`: the conversation's own). */
  dir?: string;
  /** Continue an existing conversation: a Claude Code or Codex session UUID, or an agy conversation id. */
  sessionId?: string;
  /** CLI backend to run: `"claude"` (default), `"codex"` or `"agy"` (`"gemini"` is accepted as an alias for `"agy"`). */
  agent?: Agent | "gemini";
  /** Desktop notification when the session goes idle or needs you. Default: the group's, else false (the CLI/TUI default to true). */
  notify?: boolean;
  /** Put the session in this group; the group's defaults fill in `dir`, `notify`, `agent`, `args` and `account` when they are left out. */
  group?: string;
  /**
   * Run the agent under this account (see `addAccount`). Default: the group's, else - when called from inside a
   * clamux session, e.g. by its agent through MCP - that session's account, else your default Claude login. `""`
   * picks the default login.
   */
  account?: string;
  /** Extra arguments passed to the agent CLI (`claude`, `codex` or `agy`), e.g. ["--model", "opus"]. */
  claudeArgs?: string[];
  /** Alias for `claudeArgs`. */
  args?: string[];
}

export interface WaitOptions {
  /** Reject with code TIMEOUT after this long. Default: no timeout. */
  timeoutMs?: number;
  /** How often to poll. Default: 500. */
  pollMs?: number;
  signal?: AbortSignal;
}

export interface SendOptions {
  /** Send even if the session is working or waiting (the text is typed into a busy TUI). */
  force?: boolean;
}

export interface AskResult {
  session: Session;
  /** The agent's final reply to this prompt as plain text, read from the transcript. Null if it could not be read. */
  answer: string | null;
  /** The visible screen after Claude finished (the whole interface, not just the reply). */
  screen: string;
  /** The agent's transcript file for this session, if the hooks have reported it. */
  transcriptPath: string | null;
}

export interface StateChange {
  name: string;
  from: SessionState | undefined;
  to: SessionState;
  session: Session;
}

/** How long `ask` keeps looking for the reply in the transcript after Claude reports it is done. */
const ANSWER_GRACE_MS = 10_000;

function unwrap(r: Result): void {
  if (!r.ok) throw new ClamuxError(r.code, r.error);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done);
  });
}

/**
 * Programmatic access to clamux sessions. Methods that read state (`list`, `get`, `peek`) are
 * synchronous; everything that talks to a session or waits is async. Failures throw
 * {@link ClamuxError} with a `code`.
 */
export class Clamux {
  /** All known sessions, live or not (ended/dead ones stay until `clean()`). */
  list(): Session[] {
    return snapshot(liveSessions());
  }

  get(name: string): Session | undefined {
    return this.list().find((s) => s.name === name);
  }

  /** Starts a new detached session (`claude` by default, or the CLI chosen when `opts.agent` is `"codex"` / `"agy"` / `"gemini"`). */
  async create(name: string, opts: CreateOptions = {}): Promise<Session> {
    unwrap(await createSession(name, opts.dir, {
      notify: opts.notify,
      agent: opts.agent,
      sessionId: opts.sessionId,
      group: opts.group,
      account: opts.account,
      claudeArgs: opts.args ?? opts.claudeArgs,
    }));
    return this.require(name);
  }

  /** Types a prompt into the session. Throws BUSY if it is working/waiting, unless `force`. */
  async send(name: string, prompt: string, opts: SendOptions = {}): Promise<void> {
    const s = this.require(name);
    if ((s.state === "working" || s.state === "waiting") && !opts.force) {
      throw new ClamuxError("BUSY", `'${name}' is ${s.state}; pass { force: true } to send anyway`);
    }
    unwrap(await sendPrompt(name, prompt));
  }

  /** Sends key names ("Enter", "Down", "Escape", "C-c") or literal text, e.g. to answer a permission prompt. */
  async press(name: string, ...keys: string[]): Promise<void> {
    unwrap(await pressKeys(name, keys));
  }

  /** The session's exact screen right now, asked of the session host. Prefer this over `peek` when you need it current. */
  async screen(name: string): Promise<string> {
    this.require(name);
    const r = await fetchScreen(name);
    if (!r.ok) throw new ClamuxError(r.code, r.error);
    return r.text.trimEnd();
  }

  /** The visible contents of the session's screen, read from a file the host refreshes ~8x/second (may trail slightly). */
  peek(name: string): string {
    this.require(name);
    return capturePane(name).trimEnd();
  }

  /**
   * Resolves once `predicate` holds for the session. The session must stay alive; if it dies while
   * waiting this rejects with NOT_FOUND.
   */
  waitFor(name: string, predicate: (s: Session) => boolean, opts: WaitOptions = {}): Promise<Session> {
    // When the caller is itself a clamux session, it shows as working (waiting on `name`) meanwhile.
    return delegating(name, opts.timeoutMs, () => this.poll(name, predicate, opts));
  }

  private async poll(name: string, predicate: (s: Session) => boolean, opts: WaitOptions): Promise<Session> {
    const { timeoutMs, pollMs = 500, signal } = opts;
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
    let last: Session | undefined;
    for (;;) {
      if (signal?.aborted) throw new ClamuxError("ABORTED", "aborted");
      last = this.get(name);
      if (!last || !last.live) throw new ClamuxError("NOT_FOUND", `session '${name}' is not running`);
      if (predicate(last)) return last;
      if (Date.now() >= deadline) {
        throw new ClamuxError("TIMEOUT", `timed out waiting for '${name}' (last state: ${last.state})`);
      }
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal);
    }
  }

  /** Resolves when the session is idle. */
  waitForIdle(name: string, opts: WaitOptions = {}): Promise<Session> {
    return this.waitFor(name, (s) => s.state === "idle", opts);
  }

  /**
   * Sends a prompt and waits for Claude to finish answering it (the session goes working -> idle
   * after the prompt was sent). If Claude stops to ask for permission the session sits in `waiting`
   * and this will time out - handle that with `watch()`/`press()` or a `timeoutMs`.
   */
  ask(name: string, prompt: string, opts: SendOptions & WaitOptions = {}): Promise<AskResult> {
    return delegating(name, opts.timeoutMs, () => this.askNow(name, prompt, opts));
  }

  private async askNow(name: string, prompt: string, opts: SendOptions & WaitOptions): Promise<AskResult> {
    const sentAt = Date.now() / 1000;
    await this.send(name, prompt, opts);
    // "idle" is only meaningful if the session entered it after we sent the prompt.
    const session = await this.poll(
      name,
      (s) => s.state === "idle" && (readStatus(name)?.since ?? 0) >= sentAt,
      opts,
    );
    const screen = await this.screen(name);
    // The hook that reports "idle" can fire a moment before Claude's last transcript line is flushed.
    let answer = session.agent === "codex" ? readStatus(name)?.codexReply ?? null : null;
    const giveUp = Math.min(Date.now() + ANSWER_GRACE_MS, opts.timeoutMs === undefined ? Infinity : sentAt * 1000 + opts.timeoutMs);
    while (answer === null && session.transcriptPath) {
      answer = lastAnswer(session.transcriptPath, sentAt * 1000 - 1000);
      if (answer !== null || Date.now() >= giveUp || opts.signal?.aborted) break;
      await sleep(100, opts.signal);
    }
    if (answer !== null) markSeen(name); // the caller has the reply; it is not news on the dashboard
    return { session: this.get(name) ?? session, answer, screen, transcriptPath: session.transcriptPath };
  }

  /** Clears the session's `unread` flag, as if its latest reply had been looked at. */
  markRead(name: string): void {
    this.require(name);
    markSeen(name);
  }

  /**
   * The agent's most recent reply in this session, read from its transcript (null if it has not answered yet).
   * Unlike `screen`, this is the reply text alone, without the interface around it.
   */
  lastAnswer(name: string): string | null {
    const { agent, transcriptPath } = this.require(name);
    const reply = agent === "codex" ? readStatus(name)?.codexReply : null;
    return reply ?? (transcriptPath ? lastAnswer(transcriptPath) : null);
  }

  /** Yields every state change (including sessions appearing) until `signal` aborts. */
  async *watch(opts: { pollMs?: number; signal?: AbortSignal } = {}): AsyncGenerator<StateChange> {
    const { pollMs = 500, signal } = opts;
    let prev = new Map(this.list().map((s) => [s.name, s.state] as const));
    while (!signal?.aborted) {
      await sleep(pollMs, signal);
      if (signal?.aborted) return;
      const now = this.list();
      for (const s of now) {
        if (prev.get(s.name) !== s.state) yield { name: s.name, from: prev.get(s.name), to: s.state, session: s };
      }
      prev = new Map(now.map((s) => [s.name, s.state] as const));
    }
  }

  /** Connects the current terminal to the session; resolves when the user detaches (Ctrl-b d). */
  async attach(name: string): Promise<void> {
    unwrap(await attachSession(name));
  }

  /** Stops the session. It stays saved (`resumable`), so `resume` can bring it back. */
  async kill(name: string): Promise<void> {
    unwrap(await killSession(name));
  }

  /**
   * Restarts a saved session that is not running (killed, or lost to a reboot or crash) and continues its
   * Claude conversation. `resumed` is false when no conversation had been recorded and it started fresh.
   */
  async resume(name: string): Promise<{ session: Session; resumed: boolean }> {
    const r = await resumeSession(name);
    if (!r.ok) throw new ClamuxError(r.code, r.error);
    return { session: this.require(name), resumed: r.resumed };
  }

  /**
   * Starts a new session with everything `name`'s conversation holds so far, which then goes its own way (neither
   * sees the other's later messages); `name` is not interrupted. It takes `name`'s directory, agent, arguments, group
   * and account unless `group` / `account` say otherwise (`null` / `""`: none / the default login). The new name
   * defaults to `<name>-clone`. `forked` is false if `name` never had a conversation (the clone then starts fresh).
   * Throws INVALID for agy sessions, which cannot fork a conversation.
   */
  async clone(
    name: string, to?: string, opts: { group?: string | null; account?: string | null } = {},
  ): Promise<{ session: Session; forked: boolean }> {
    const r = await cloneSession(name, to, opts);
    if (!r.ok) throw new ClamuxError(r.code, r.error);
    return { session: this.require(r.name), forked: r.forked };
  }

  /** Renames a session, running or not; a running one keeps running. Throws EXISTS if the new name is taken. */
  async rename(name: string, to: string): Promise<Session> {
    unwrap(await renameSession(name, to));
    return this.get(to) as Session;
  }

  /** Deletes a session that is not running, along with its saved record. Throws BUSY if it is running. */
  forget(name: string): void {
    unwrap(forgetSession(name));
  }

  /** Removes status entries of sessions that are neither running nor saved. Returns their names. */
  clean(): string[] {
    return cleanStale();
  }

  /** All groups, with their defaults and sessions. */
  groups(): GroupInfo[] {
    const members = groupMembers();
    return Object.entries(readGroups())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, g]) => ({ ...g, name, sessions: (members.get(name) ?? []).sort() }));
  }

  /** Creates a group, or changes the defaults of an existing one. Sessions already in it keep their settings. */
  setGroup(name: string, settings: GroupSettings = {}): GroupInfo {
    unwrap(setGroup(name, settings));
    return this.groups().find((g) => g.name === name) as GroupInfo;
  }

  /** Deletes a group; its sessions keep running, without a group. */
  removeGroup(name: string): void {
    unwrap(removeGroup(name));
  }

  /** Agent accounts other than the default one. */
  accounts(): AccountInfo[] {
    const users = accountMembers();
    return Object.entries(readAccounts())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, a]) => ({ name, dir: a.dir, ...(a.agent && a.agent !== "claude" ? { agent: a.agent, email: null } : { email: accountEmail(a.dir) }), sessions: (users.get(name) ?? []).sort() }));
  }

  /**
   * Adds a named agent account: its own config directory (`dir`, or a new one under ~/.clamux/accounts). A new
   * directory shares the default account's settings, skills, agents, commands, plugins and MCP servers unless
   * `share` is false. It still has to log in once: run `clamux account login <name>` in a terminal.
   */
  addAccount(name: string, opts: { dir?: string; share?: boolean; agent?: Agent | "gemini" } = {}): AccountInfo {
    const r = addAccount(name, opts);
    if (!r.ok) throw new ClamuxError(r.code, r.error);
    return this.accounts().find((a) => a.name === name) as AccountInfo;
  }

  /** Unregisters an account (its directory stays on disk). Throws BUSY while sessions use it. */
  removeAccount(name: string): void {
    unwrap(removeAccount(name));
  }

  /** Puts a session in a group, or takes it out of its group with `null`. */
  moveToGroup(name: string, group: string | null): void {
    unwrap(moveSession(name, group));
  }

  /**
   * Usage of every Claude Code conversation on this machine (clamux sessions or not): limits, cost per day, project,
   * model and tool, and where the limit goes. Costs are API list prices; on a subscription they show proportions.
   */
  async usage(opts: UsageOptions = {}): Promise<Report> {
    const { buildReport } = await import("./usage/report.js");
    const r = buildReport({ period: opts.days ?? 1, account: opts.account ?? null, group: opts.group ?? null });
    if (opts.agyQuota) r.agyQuota = await (await import("./usage/quota.js")).agyQuota(opts.account);
    return r;
  }

  /**
   * Continues a long conversation in a fresh one: the session writes a handoff document, its conversation is cleared,
   * and the new one starts from the document (same session name). `model` switches model afterwards.
   */
  async handoff(name: string, opts: { model?: string } = {}): Promise<{ generation: number; document: string }> {
    const { prepareHandoff, finishHandoff } = await import("./handoff.js");
    const prep = await prepareHandoff(name);
    if (!prep.ok) throw new ClamuxError(prep.code, prep.error);
    const fin = await finishHandoff(name, opts);
    if (!fin.ok) throw new ClamuxError(fin.code, fin.error);
    return { generation: fin.gen, document: prep.doc };
  }

  private require(name: string): Session {
    const s = this.get(name);
    if (!s || !s.live) throw new ClamuxError("NOT_FOUND", `no live session '${name}'`);
    return s;
  }
}
