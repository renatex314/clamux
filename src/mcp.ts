import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Clamux, type Session } from "./client.js";
import { ClamuxError } from "./errors.js";

const cx = new Clamux();

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });
const json = (v: unknown): ToolResult => text(JSON.stringify(v, null, 2));
const fail = (t: string): ToolResult => ({ ...text(t), isError: true });

/** Runs a tool body; clamux failures become tool errors the model can read and react to. */
async function run(body: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof ClamuxError) return fail(`${e.code}: ${e.message}`);
    return fail(e instanceof Error ? e.message : String(e));
  }
}

const brief = (s: Session) => ({
  name: s.name, agent: s.agent, state: s.state, detail: s.detail || undefined,
  unread: s.unread || undefined, waiting_on: s.waitingOn.length ? s.waitingOn : undefined, for_seconds: Math.round(s.ageS),
  dir: s.cwd, group: s.group ?? undefined, account: s.account ?? undefined, live: s.live, resumable: s.resumable,
});

const name = z.string().describe("Session name, as shown by list_sessions");
const timeout = (def: number) =>
  z.number().int().min(1).max(3600).default(def).describe("How long to wait, in seconds");

/** What a caller needs to know when a session did not finish: its state, and the screen if it wants input. */
async function stalled(session: Session): Promise<ToolResult> {
  const screen = await cx.screen(session.name).catch(() => "");
  const hint = session.state === "waiting"
    ? "It is waiting for input (a permission prompt?). Read the screen, then answer with press_keys."
    : session.state === "starting"
      ? "It has not started yet - usually Claude's first-time 'trust this folder' prompt. Read the screen, then press_keys (for example Down, Enter to trust it)."
      : "It is still working. Call wait_for_session to keep waiting, or get_answer when it is idle.";
  return text(`Session '${session.name}' is ${session.state}. ${hint}\n\n--- screen ---\n${screen}`);
}

export async function runMcp(): Promise<void> {
  const version = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
  const server = new McpServer({ name: "clamux", version }, {
    instructions:
      "Drives interactive Claude Code, Codex and Antigravity CLI (agy / Gemini) sessions that keep running in the background. Typical flow: create_session (pass agent: 'claude', 'codex' or 'agy'/'gemini'), " +
      "then ask (send a prompt and get the agent's reply), repeat, and kill_session when done. A session that was " +
      "killed or lost (e.g. after a reboot) can be brought back with resume_session. If a session is 'waiting', " +
      "it needs a keypress: read_screen, then press_keys.",
  });

  server.registerTool("list_sessions", {
    title: "List sessions",
    description: "List all known Claude Code, Codex and Antigravity CLI (agy) sessions with their agent ('claude', 'codex' or 'agy') and state: working, idle, waiting (needs input), starting, ended or dead. 'unread' marks an idle session whose latest reply nobody has read yet; 'waiting_on' lists the sessions it is waiting on (ask / wait_for_session). 'resumable' sessions are not running but can be restarted with resume_session.",
    annotations: { readOnlyHint: true },
  }, () => run(() => json(cx.list().map(brief))));

  server.registerTool("list_groups", {
    title: "List groups",
    description: "List session groups: each has defaults (dir, agent, args, notify) for the sessions created in it, and the names of its sessions. Pass a group to create_session to use them.",
    annotations: { readOnlyHint: true },
  }, () => run(() => json(cx.groups())));

  server.registerTool("list_accounts", {
    title: "List accounts",
    description: "List the agent accounts sessions can run under (besides the default login): name, who it is logged in as, and its sessions. Pass one as account to create_session, e.g. to spread work across subscriptions.",
    annotations: { readOnlyHint: true },
  }, () => run(() => json(cx.accounts())));

  server.registerTool("create_session", {
    title: "Create session",
    description: "Start a new Claude Code, Codex or Antigravity CLI (agy) session in a directory. It runs in the background until killed. Returns once the agent has started; if it is stuck on a startup/trust prompt, the result says so and includes the screen.",
    inputSchema: {
      name: z.string().describe("Letters, digits, - and _ only (max 32 characters)"),
      dir: z.string().optional().describe("Working directory (default: the directory clamux was started in)"),
      agent: z.enum(["claude", "codex", "agy", "gemini"]).optional().describe("Agent CLI to run: 'claude' (default), 'codex' or 'agy' ('gemini' is an alias for 'agy')"),
      session_id: z.string().optional().describe("Continue an existing conversation: a Claude Code or Codex session UUID, or an agy conversation id. The directory defaults to the one that conversation ran in"),
      claude_args: z.array(z.string()).optional().describe('Extra arguments for the agent CLI, e.g. ["--model", "opus"]'),
      notify: z.boolean().optional().describe("Desktop notification when the session finishes or needs input (default: the group's, else false)"),
      group: z.string().optional().describe("Put the session in this group (see list_groups); the group's defaults fill in dir, agent, claude_args, notify and account when they are left out"),
      account: z.string().optional().describe("Run the matching agent under this account (see list_accounts). Default: the group's, else the account the calling session runs under, else the default login. Pass \"\" for the default login"),
    },
  }, ({ name: n, dir, agent, session_id, claude_args, notify, group, account }) => run(async () => {
    const created = await cx.create(n, { dir, agent, sessionId: session_id, claudeArgs: claude_args, notify, group, account });
    const s = await cx.waitFor(n, (x) => x.state !== "starting", { timeoutMs: 20_000 }).catch(() => cx.get(n) ?? created);
    return s.state === "starting" ? stalled(s) : json(brief(s));
  }));

  server.registerTool("ask", {
    title: "Ask a session",
    description: "Send a prompt to a session and wait for the agent (Claude, Codex or agy) to finish answering; returns its final reply as text. If it stops for a permission prompt or runs past the timeout, returns the session state and screen instead (use press_keys / wait_for_session). Fails with BUSY if the session is already working.",
    inputSchema: {
      name,
      prompt: z.string().min(1),
      timeout_seconds: timeout(300),
      force: z.boolean().optional().describe("Send even if the session is busy (the text is typed into a working session)"),
    },
  }, ({ name: n, prompt, timeout_seconds, force }) => run(async () => {
    try {
      const r = await cx.ask(n, prompt, { timeoutMs: timeout_seconds * 1000, force });
      return text(r.answer ?? `(the reply could not be read from the transcript; this is the screen)\n\n${r.screen}`);
    } catch (e) {
      if (e instanceof ClamuxError && e.code === "TIMEOUT") return stalled(cx.get(n) as Session);
      throw e;
    }
  }));

  server.registerTool("send_prompt", {
    title: "Send a prompt",
    description: "Type a prompt into a session and return immediately, without waiting for the answer. Use wait_for_session and get_answer afterwards, or use ask to do all three. Fails with BUSY if the session is working or waiting.",
    inputSchema: { name, prompt: z.string().min(1), force: z.boolean().optional() },
  }, ({ name: n, prompt, force }) => run(async () => {
    await cx.send(n, prompt, { force });
    return text(`Sent to '${n}'.`);
  }));

  server.registerTool("wait_for_session", {
    title: "Wait for a session",
    description: "Wait until a session stops working. Returns the agent's latest reply if it is idle, or the screen if it needs input.",
    inputSchema: { name, timeout_seconds: timeout(300) },
    annotations: { readOnlyHint: true },
  }, ({ name: n, timeout_seconds }) => run(async () => {
    try {
      const s = await cx.waitFor(n, (x) => x.state !== "working" && x.state !== "starting", { timeoutMs: timeout_seconds * 1000 });
      if (s.state !== "idle") return stalled(s);
      const answer = cx.lastAnswer(n);
      if (answer !== null) cx.markRead(n);
      return text(answer ?? "(idle; no reply yet)");
    } catch (e) {
      if (e instanceof ClamuxError && e.code === "TIMEOUT") return stalled(cx.get(n) as Session);
      throw e;
    }
  }));

  server.registerTool("get_answer", {
    title: "Get the latest answer",
    description: "The agent's most recent reply in a session, as plain text, without sending anything.",
    inputSchema: { name },
    annotations: { readOnlyHint: true },
  }, ({ name: n }) => run(() => {
    const answer = cx.lastAnswer(n);
    if (answer !== null) cx.markRead(n);
    return text(answer ?? "(no reply yet)");
  }));

  server.registerTool("read_screen", {
    title: "Read the screen",
    description: "The session's current terminal screen as text. Use it to see what a 'waiting' session is asking before answering with press_keys.",
    inputSchema: { name },
    annotations: { readOnlyHint: true },
  }, ({ name: n }) => run(async () => text(await cx.screen(n))));

  server.registerTool("press_keys", {
    title: "Press keys",
    description: "Send keystrokes to a session, in order. Named keys: Enter, Escape, Tab, Space, BSpace, Up, Down, Left, Right, Home, End, PageUp, PageDown, Delete, and C-x for Ctrl-x (e.g. C-c). Any other string is typed literally. Example: answer a permission prompt with [\"Down\", \"Enter\"] or [\"y\"].",
    inputSchema: { name, keys: z.array(z.string()).min(1) },
  }, ({ name: n, keys }) => run(async () => {
    await cx.press(n, ...keys);
    return text(`Pressed ${keys.join(" ")} in '${n}'.`);
  }));

  server.registerTool("resume_session", {
    title: "Resume a session",
    description: "Restart a saved session that is not running (killed, or lost to a reboot or crash) and continue its Claude, Codex or agy conversation where it left off. If it never had a conversation it starts fresh.",
    inputSchema: { name },
  }, ({ name: n }) => run(async () => {
    const r = await cx.resume(n);
    return text(`Resumed '${n}'${r.resumed ? "" : " (fresh: no conversation had been recorded)"}.`);
  }));

  server.registerTool("clone_session", {
    title: "Clone a session",
    description: "Start a new session that begins with everything another session's conversation holds so far (e.g. yourself, to split work, or before trying something risky) and then goes its own way: neither sees the other's later messages, and the source is not interrupted. It takes the source's dir, agent, args, group and account. Not for agy sessions.",
    inputSchema: {
      name,
      new_name: z.string().optional().describe("Name for the clone (default: <name>-clone)"),
      group: z.string().optional().describe("Group for the clone (default: the source's; \"\" for none)"),
      account: z.string().optional().describe("Claude account for the clone (default: the source's; \"\" for the default login)"),
    },
  }, ({ name: n, new_name, group, account }) => run(async () => {
    const { session, forked } = await cx.clone(n, new_name, { group: group === "" ? null : group, account });
    const s = await cx.waitFor(session.name, (x) => x.state !== "starting", { timeoutMs: 20_000 }).catch(() => cx.get(session.name) ?? session);
    if (s.state === "starting") return stalled(s);
    return json({ ...brief(s), forked });
  }));

  server.registerTool("rename_session", {
    title: "Rename a session",
    description: "Give a session a new name. A running session keeps running (and keeps its conversation); fails with EXISTS if the name is taken.",
    inputSchema: { name, new_name: z.string().describe("Letters, digits, - and _ only (max 32 characters)") },
  }, ({ name: n, new_name }) => run(async () => {
    await cx.rename(n, new_name);
    return text(`Renamed '${n}' to '${new_name}'.`);
  }));

  server.registerTool("kill_session", {
    title: "Kill a session",
    description: "Stop a running session. It stays saved, so resume_session can bring it back; use forget_session to delete it for good.",
    inputSchema: { name },
    annotations: { destructiveHint: true },
  }, ({ name: n }) => run(async () => {
    await cx.kill(n);
    return text(`Killed '${n}'. It can be resumed.`);
  }));

  server.registerTool("forget_session", {
    title: "Forget a session",
    description: "Delete a stopped session and its saved record permanently (its conversation can no longer be resumed through clamux). Fails with BUSY if it is running - kill it first.",
    inputSchema: { name },
    annotations: { destructiveHint: true },
  }, ({ name: n }) => run(() => {
    cx.forget(n);
    return text(`Forgot '${n}'.`);
  }));

  server.registerTool("usage_summary", {
    title: "Usage summary",
    description: "Token usage across agents and reported usage limits (5-hour and weekly windows, with a projection to the reset), cost per day, project, model and tool, and where the limit goes (fixed context, tool results, cache rewrites). Dollar estimates cover supported models with reported token counts. Use it when the user asks about usage, limits or what is spending them.",
    inputSchema: {
      agy_quota: z.boolean().optional().describe("Ask Antigravity CLI for current model quotas"),
      days: z.number().int().min(1).max(120).optional().describe("Days back from today (1 = today, the default)."),
      account: z.string().optional().describe("Only this account ('default' for the default login)."),
    },
    annotations: { readOnlyHint: true },
  }, ({ days, account, agy_quota }) => run(async () => {
    const r = await cx.usage({ days, account, agyQuota: agy_quota });
    const { renderStats } = await import("./usage/text.js");
    return text(renderStats(r, false));
  }));

  server.registerTool("handoff_session", {
    title: "Hand off a session",
    description: "Continue a session's long conversation in a fresh one: the session writes a handoff document (goal, decisions, files, state, next steps), its conversation is cleared, and it continues from the document under the same name. Every request re-reads the whole context, so this makes later turns much cheaper. Only between turns (idle). Optionally switch model afterwards.",
    inputSchema: { name, model: z.string().optional().describe("Model to continue with, e.g. 'sonnet'.") },
  }, ({ name: n, model }) => run(async () => {
    const r = await cx.handoff(n, { model });
    return text(`Handed off '${n}': it now runs generation ${r.generation} from this document.\n\n${r.document}`);
  }));

  await server.connect(new StdioServerTransport());
}
