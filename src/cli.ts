import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { accountEnv } from "./accounts.js";
import { parseAgent } from "./saved.js";
import { runHook } from "./hook.js";
import { fmtAge, snapshot, type DisplayState } from "./status.js";
import { attachSession } from "./attach.js";
import { childEnv } from "./env.js";
import { configFile, SETTINGS } from "./paths.js";
import { logoLines } from "./logo.js";
import {
  accountEmail, accountMembers, addAccount, capturePane, cleanStale, createSession, defaultClaudeDir, forgetSession,
  groupMembers, cloneSession, killSession, liveSessions, moveSession, readAccounts, readConfig, readGroups, removeAccount, removeGroup, renameSession,
  resumeSession, sendPrompt, setGroup, writeConfig, type HandoffPolicy, type Result,
} from "./sessions.js";

const HELP = `clamux - manage multiple Claude Code, Codex and Antigravity CLI (agy) sessions, with live working/idle status.

  clamux                          open the interactive dashboard (TUI)
  clamux new <name> [dir] [-g <group>] [-A <account>] [-a claude|codex|agy] [-s <session id>] [-d] [--notify|--no-notify] [-- <agent args>]
  clamux ls
  clamux attach <name>            (detach with Ctrl-b d)
  clamux send <name> <prompt...> [--force]
  clamux peek <name>
  clamux kill <name>              stop it; it stays saved and can be resumed
  clamux resume <name> [-d]       restart a saved session, continuing its conversation
  clamux resume --all             restart every saved session that is not running
  clamux clone <name> [new-name] [-g <group>|--no-group] [-A <account>|--no-account] [-d]
                                  a new session that starts with <name>'s conversation and goes its own way
  clamux rename <name> <new-name> rename a session (a running one keeps running)
  clamux forget <name>            delete a stopped session and its saved record
  clamux clean                    remove status files of sessions that are gone
  clamux group ls                 list groups and their defaults
  clamux group set <group> [--dir <dir>|--no-dir] [-A <account>|--no-account] [-a claude|codex|agy] [--notify|--no-notify]
                  [--effort low|medium|high|xhigh|max|--no-effort] [--handoff-at <tokens>] [--handoff suggest|auto|off]
                  [--handoff-idle|--no-handoff-idle] [--handoff-model <model>] [--mcp a,b|--all-mcp]
                  [--disable-plugin <id>...|--all-plugins] [-- <agent args>]
                                  create a group, or change its defaults for new sessions
  clamux group rm <group>         delete a group (its sessions stay, without a group)
  clamux group move <name> [group]  put a session in a group (no group: take it out)
  clamux account ls               list named accounts and their agents
  clamux account add <name> [-a claude|codex|agy] [--dir <config dir>] [--no-share]
                                  register a login directory for this agent
  clamux account login <name>     log in through Claude Code, Codex or gcloud (agy)
  clamux account rm <name>        unregister an account (its directory stays on disk)
  clamux mcp                      run as an MCP server on stdio (for Claude Code, Codex, agy, and other MCP clients)
  clamux config                   show the settings that apply to every session
  clamux config skip-permissions on|off
                                  skip tool approval prompts for Claude Code, Codex and Antigravity CLI
  clamux notify                   show a test desktop notification (and why it failed, if it did)
  clamux stats [--agy-quota] [--days N] [-A <account>] [-g <group>] [--json]
                                  usage: limits, cost per day/project/model, tools, where the limit goes
  clamux handoff <name> [--model <model>] [--yes]
                                  continue a long conversation in a fresh one, from a summary it writes itself
  clamux profile ls|measure [-A <account>] [--dir <dir>]
                                  what each MCP server and plugin adds to every request
  clamux diagram auto on|off [<name>]
                                  draw a diagram of what changed at the end of every turn (default off)
  clamux pipeline ...             run tasks through pipelines of agents, checks and your approval
                                  (clamux pipeline help; also the pipeline tab of the dashboard)
  clamux setup [--remove]         register the MCP server, the usage skill and the Claude Code plugin
  clamux remote login|logout      remote access from the clamux-mobile app (opt-in; see clamux remote help)

Status comes from lifecycle hooks (loaded per session via \`claude --settings\` for Claude Code,
\`$CODEX_HOME/hooks.json\` for Codex, and \`~/.gemini/config/hooks.json\` for Antigravity CLI).`;

/** The help text, with the logo above it when printing in color to a terminal. */
function helpText(): string {
  if (!process.stdout.isTTY || process.env.NO_COLOR || process.env.TERM === "dumb") return HELP;
  return `${logoLines().join("\n")}\n\n${HELP}`;
}

const COLORS: Record<DisplayState, string> = {
  working: "33", waiting: "31;1", idle: "32", starting: "36", dead: "31", ended: "90", "stale?": "35",
};

function die(msg: string): never {
  console.error(`clamux: ${msg}`);
  process.exit(1);
}

function must(r: Result): void {
  if (!r.ok) die(r.error);
}

/** On a terminal, paths under the home directory are shown as ~/...; piped output keeps them absolute. */
function shown(dir: string): string {
  const h = os.homedir();
  return process.stdout.isTTY && (dir === h || dir.startsWith(h + path.sep)) ? "~" + dir.slice(h.length) : dir;
}

function ls(): void {
  const rows = snapshot(liveSessions());
  if (rows.length === 0) return void console.log("no sessions (clamux new <name>)");
  const color = process.stdout.isTTY;
  const w = Math.max(4, ...rows.map((r) => r.name.length));
  const gw = Math.max(5, ...rows.map((r) => (r.group ?? "-").length));
  const dw = Math.min(50, Math.max(6, ...rows.map((r) => r.detail.length)));
  // The ACCOUNT column only shows up once there is more than one account.
  const aw = Object.keys(readAccounts()).length ? Math.max(7, ...rows.map((r) => (r.account ?? "-").length)) : 0;
  const acct = (v: string) => (aw ? `${v.padEnd(aw)}  ` : "");
  console.log(`${"NAME".padEnd(w)}  ${"GROUP".padEnd(gw)}  ${acct("ACCOUNT")}${"AGENT".padEnd(6)}  ${"STATE".padEnd(8)}  ${"FOR".padEnd(7)}  ${"DETAIL".padEnd(dw)}  DIR`);
  for (const r of rows) {
    // On a terminal an idle session with a reply nobody has read yet stands out; piped output keeps "idle".
    const s = (color && r.unread ? "unread" : r.state).padEnd(8);
    const state = color ? `\x1b[${r.unread ? "92;1" : COLORS[r.state]}m${s}\x1b[0m` : s;
    console.log(`${r.name.padEnd(w)}  ${(r.group ?? "-").padEnd(gw)}  ${acct(r.account ?? "-")}${r.agent.padEnd(6)}  ${state}  ${fmtAge(r.ageS).padEnd(7)}  ${r.detail.padEnd(dw)}  ${shown(r.cwd)}`);
  }
}

function group([sub, ...rest]: string[], agentArgs: string[]): void {
  switch (sub) {
    case undefined:
    case "ls": {
      const groups = readGroups();
      const members = groupMembers();
      const names = Object.keys(groups).sort();
      if (names.length === 0) return void console.log("no groups (clamux group set <group> --dir <dir>)");
      for (const n of names) {
        const g = groups[n]!;
        const parts = [
          `dir: ${g.dir ? shown(g.dir) : "(current directory)"}`,
          `notify: ${g.notify === false ? "off" : "on"}`,
          ...(g.agent ? [`agent: ${g.agent}`] : []),
          ...(g.account ? [`account: ${g.account}`] : []),
          ...(g.args?.length ? [`args: ${g.args.join(" ")}`] : []),
          ...(g.effort ? [`effort: ${g.effort}`] : []),
          ...(g.handoff ? [`handoff: ${g.handoff.mode ?? "suggest"} at ${g.handoff.at ?? 120000}${g.handoff.idle ? " +idle" : ""}${g.handoff.model ? ` -> ${g.handoff.model}` : ""}`] : []),
          ...(g.profile?.mcp ? [`mcp: ${g.profile.mcp.join(",") || "(none)"}`] : []),
          ...(g.profile?.disablePlugins?.length ? [`plugins off: ${g.profile.disablePlugins.join(",")}`] : []),
        ];
        const ss = members.get(n) ?? [];
        console.log(`${n}  ${parts.join("  ")}\n  sessions: ${ss.length ? ss.sort().join(", ") : "-"}`);
      }
      return;
    }
    case "set": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          dir: { type: "string" },
          "no-dir": { type: "boolean" },
          agent: { type: "string", short: "a" },
          notify: { type: "boolean" },
          "no-notify": { type: "boolean" },
          "no-args": { type: "boolean" },
          account: { type: "string", short: "A" },
          "no-account": { type: "boolean" },
          effort: { type: "string" },
          "no-effort": { type: "boolean" },
          "handoff-at": { type: "string" },
          handoff: { type: "string" },
          "handoff-idle": { type: "boolean" },
          "no-handoff-idle": { type: "boolean" },
          "handoff-model": { type: "string" },
          mcp: { type: "string" },
          "all-mcp": { type: "boolean" },
          "disable-plugin": { type: "string", multiple: true },
          "all-plugins": { type: "boolean" },
        },
      });
      const [name] = positionals;
      if (!name) die("usage: clamux group set <group> [--dir <dir>|--no-dir] [-A <account>|--no-account] [-a claude|codex|agy] [--notify|--no-notify] [--no-args | -- <agent args>]");
      const isNew = !readGroups()[name];
      must(setGroup(name, {
        dir: values["no-dir"] ? null : values.dir,
        // A new group notifies, like a session started from the CLI.
        notify: values["no-notify"] ? false : values.notify || isNew ? true : undefined,
        agent: values.agent as "claude" | "codex" | "agy" | "gemini" | undefined,
        args: values["no-args"] ? null : agentArgs.length ? agentArgs : undefined,
        account: values["no-account"] ? null : values.account,
        effort: values["no-effort"] ? null : values.effort,
        handoff: handoffFields(values),
        profile: values["all-mcp"] || values.mcp !== undefined || values["disable-plugin"] || values["all-plugins"]
          ? {
            mcp: values["all-mcp"] ? undefined : values.mcp !== undefined ? values.mcp.split(",").map((x) => x.trim()).filter(Boolean) : readGroups()[name]?.profile?.mcp,
            disablePlugins: values["all-plugins"] ? [] : values["disable-plugin"] ?? readGroups()[name]?.profile?.disablePlugins,
          }
          : undefined,
      }));
      return void console.log(`${isNew ? "created" : "updated"} group '${name}'`);
    }
    case "rm": {
      if (!rest[0]) die("usage: clamux group rm <group>");
      must(removeGroup(rest[0]));
      return void console.log(`deleted group '${rest[0]}'`);
    }
    case "move": {
      if (!rest[0]) die("usage: clamux group move <name> [group]");
      must(moveSession(rest[0], rest[1] ?? null));
      return void console.log(rest[1] ? `moved '${rest[0]}' to '${rest[1]}'` : `took '${rest[0]}' out of its group`);
    }
    default:
      die(`unknown group command '${sub}' (ls, set, rm, move)`);
  }
}

function account([sub, ...rest]: string[]): void {
  switch (sub) {
    case undefined:
    case "ls": {
      const accounts = readAccounts();
      const users = accountMembers();
      const who = (dir: string | null) => accountEmail(dir) ?? "not logged in";
      console.log(`(default)  ${who(null)}  ${shown(defaultClaudeDir())}`);
      for (const n of Object.keys(accounts).sort()) {
        const a = accounts[n]!;
        const ss = users.get(n) ?? [];
        console.log(`${n}  ${a.agent && a.agent !== "claude" ? a.agent : who(a.dir)}  ${shown(a.dir)}${ss.length ? `\n  sessions: ${ss.sort().join(", ")}` : ""}`);
      }
      if (!Object.keys(accounts).length) console.log("\nno other accounts (clamux account add <name>)");
      return;
    }
    case "add": {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true, options: { agent: { type: "string", short: "a" }, dir: { type: "string" }, "no-share": { type: "boolean" } },
      });
      const [name] = positionals;
      if (!name) die("usage: clamux account add <name> [-a claude|codex|agy] [--dir <config dir>] [--no-share]");
      const agent = parseAgent(values.agent);
      const r = addAccount(name, { agent, dir: values.dir, share: !values["no-share"] });
      if (!r.ok) die(r.error);
      console.log(`added account '${name}' (${shown(r.dir)})`);
      if (r.shared.length) console.log(`shared with the default account: ${r.shared.join(", ")}`);
      if (agent === "claude" && accountEmail(r.dir)) return void console.log(`logged in as ${accountEmail(r.dir)}`);
      console.log(`next: clamux account login ${name}   (then: clamux new <session> -A ${name})`);
      return;
    }
    case "login": {
      const name = rest[0] ?? die("usage: clamux account login <name>");
      const a = readAccounts()[name] ?? die(`no account '${name}' (clamux account ls)`);
      if (!process.stdin.isTTY) die("logging in needs an interactive terminal");
      if (a.agent === "codex" || a.agent === "agy") {
        const google = a.agent === "agy";
        const cmd = google ? "gcloud" : "codex";
        const args = google ? ["auth", "application-default", "login"] : ["login"];
        const env = google ? { CLOUDSDK_CONFIG: a.dir } : accountEnv("codex", a.dir);
        const r = spawnSync(cmd, args, { stdio: "inherit", env: childEnv(env), shell: process.platform === "win32" });
        if (r.error || r.status !== 0) die(`${cmd} login failed: ${r.error?.message ?? r.status}`);
        return;
      }
      console.log(`starting Claude Code in account '${name}': log in (or run /login), then exit with /exit or Ctrl-c twice`);
      const r = spawnSync("claude", [], {
        stdio: "inherit", cwd: os.homedir(), env: childEnv({ CLAUDE_CONFIG_DIR: a.dir }), shell: process.platform === "win32",
      });
      if (r.error) die(`could not start claude: ${r.error.message}`);
      const email = accountEmail(a.dir);
      return void console.log(email ? `account '${name}' is logged in as ${email}` : `account '${name}' is not logged in yet`);
    }
    case "rm": {
      if (!rest[0]) die("usage: clamux account rm <name>");
      const dir = readAccounts()[rest[0]]?.dir;
      must(removeAccount(rest[0]));
      return void console.log(`removed account '${rest[0]}'; its directory is still at ${dir}`);
    }
    default:
      die(`unknown account command '${sub}' (ls, add, login, rm)`);
  }
}

function handoffFields(v: Record<string, unknown>): HandoffPolicy | undefined {
  const h: HandoffPolicy = {};
  if (typeof v["handoff-at"] === "string") {
    const n = Number(String(v["handoff-at"]).replace(/k$/i, "000"));
    if (!Number.isFinite(n)) die("--handoff-at takes a number of tokens, e.g. 120000 or 120k");
    h.at = n;
  }
  if (typeof v.handoff === "string") h.mode = v.handoff as HandoffPolicy["mode"];
  if (v["handoff-idle"]) h.idle = true;
  if (v["no-handoff-idle"]) h.idle = false;
  if (typeof v["handoff-model"] === "string") h.model = v["handoff-model"];
  return Object.keys(h).length ? h : undefined;
}

async function main(): Promise<void> {
  let argv = process.argv.slice(2);
  let claudeArgs: string[] = [];
  const dd = argv.indexOf("--");
  if (dd >= 0) [argv, claudeArgs] = [argv.slice(0, dd), argv.slice(dd + 1)];

  const [cmd = "tui", ...rest] = argv;
  if (cmd === "hook") return runHook(rest[0]);
  if (cmd === "statusline") { // run by Claude Code in clamux sessions, often: keep it light
    const { runStatusLine } = await import("./usage/statusline.js");
    return runStatusLine();
  }
  if (cmd === "host") { // internal: the detached process that owns one session
    const name = rest[0] ?? die("usage: clamux host <name>");
    const { hostMain } = await import("./host.js");
    return hostMain(name, JSON.parse(fs.readFileSync(configFile(name), "utf8")), SETTINGS);
  }
  if (cmd === "-h" || cmd === "--help" || cmd === "help") return void console.log(helpText());

  switch (cmd) {
    case "setup": {
      const { values } = parseArgs({ args: rest, options: { remove: { type: "boolean" } } });
      const { setup, unsetup } = await import("./setup.js");
      const r = values.remove ? unsetup() : setup();
      r.lines.forEach((l) => console.log(l));
      if (!r.ok) process.exit(1);
      return;
    }
    case "notify": {
      const { notifyTest, NOTIFY_LOG } = await import("./notify.js");
      const r = notifyTest("clamux", "Test notification - if you can see this, notifications work");
      if (r.out) console.log(r.out);
      console.log(r.ok
        ? `notification sent; if none appeared, check the OS notification settings (errors from sessions go to ${NOTIFY_LOG})`
        : "the notification failed (see above)");
      if (!r.ok) process.exit(1);
      return;
    }
    case "remote": { // opt-in remote access: loaded only here
      const { runRemote } = await import("./remote/cli.js");
      return runRemote(rest);
    }
    case "mcp": {
      const { runMcp } = await import("./mcp.js");
      return runMcp();
    }
    case "tui": {
      if (!process.stdin.isTTY) die("the dashboard needs an interactive terminal");
      const { runTui } = await import("./tui.js");
      return runTui();
    }
    case "ls":
      return ls();
    case "new": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          agent: { type: "string", short: "a" },
          session: { type: "string", short: "s" },
          group: { type: "string", short: "g" },
          account: { type: "string", short: "A" },
          detach: { type: "boolean", short: "d" },
          notify: { type: "boolean" },
          "no-notify": { type: "boolean" },
        },
      });
      const [name, dir] = positionals;
      if (!name) die("usage: clamux new <name> [dir] [-g <group>] [-A <account>] [-a claude|codex|agy] [-s <session id>] [-d] [--notify|--no-notify] [-- <agent args>]");
      must(await createSession(name, dir, {
        // Notifications are on by default, unless the group says otherwise.
        notify: values["no-notify"] ? false : values.notify ? true : (values.group ? readGroups()[values.group]?.notify : undefined) ?? true,
        agent: values.agent as "claude" | "codex" | "agy" | "gemini" | undefined,
        sessionId: values.session,
        group: values.group,
        account: values.account,
        claudeArgs: claudeArgs.length ? claudeArgs : undefined,
      }));
      console.log(`started '${name}'`);
      if (!values.detach) must(await attachSession(name));
      return;
    }
    case "clone": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          group: { type: "string", short: "g" },
          "no-group": { type: "boolean" },
          account: { type: "string", short: "A" },
          "no-account": { type: "boolean" },
          detach: { type: "boolean", short: "d" },
        },
      });
      const [name, to] = positionals;
      if (!name) die("usage: clamux clone <name> [new-name] [-g <group>|--no-group] [-A <account>|--no-account] [-d]");
      const r = await cloneSession(name, to, {
        group: values["no-group"] ? null : values.group,
        account: values["no-account"] ? "" : values.account,
      });
      if (!r.ok) die(r.error);
      console.log(r.forked ? `cloned '${name}' as '${r.name}'` : `'${name}' had no conversation yet; started '${r.name}' fresh with its settings`);
      if (!values.detach) must(await attachSession(r.name));
      return;
    }
    case "attach": {
      if (!rest[0]) die("usage: clamux attach <name>");
      return must(await attachSession(rest[0]));
    }
    case "send": {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true, options: { force: { type: "boolean" } },
      });
      const [name, ...words] = positionals;
      if (!name || words.length === 0) die("usage: clamux send <name> <prompt...> [--force]");
      const row = snapshot(liveSessions()).find((r) => r.name === name);
      if (row && (row.state === "working" || row.state === "waiting") && !values.force) {
        die(`'${name}' is ${row.state}; the text would be typed into a busy session. Use --force to send anyway.`);
      }
      must(await sendPrompt(name, words.join(" ")));
      return void console.log(`sent to '${name}'`);
    }
    case "peek": {
      if (!rest[0]) die("usage: clamux peek <name>");
      if (!liveSessions().has(rest[0])) die(`no live session '${rest[0]}'`);
      return void console.log(capturePane(rest[0]).trimEnd());
    }
    case "kill": {
      if (!rest[0]) die("usage: clamux kill <name>");
      must(await killSession(rest[0]));
      return void console.log(`killed '${rest[0]}'`);
    }
    case "resume": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { detach: { type: "boolean", short: "d" }, all: { type: "boolean" } },
      });
      if (values.all) {
        const todo = snapshot(liveSessions()).filter((r) => r.resumable);
        for (const r of todo) {
          const res = await resumeSession(r.name);
          console.log(res.ok ? `resumed '${r.name}'${res.resumed ? "" : " (fresh: no conversation recorded)"}` : `${r.name}: ${res.error}`);
        }
        return void (todo.length === 0 && console.log("nothing to resume"));
      }
      const [name] = positionals;
      if (!name) die("usage: clamux resume <name> [-d] | clamux resume --all");
      const res = await resumeSession(name);
      if (!res.ok) die(res.error);
      console.log(`resumed '${name}'${res.resumed ? "" : " (fresh: no conversation recorded)"}`);
      if (!values.detach) must(await attachSession(name));
      return;
    }
    case "rename": {
      if (!rest[0] || !rest[1]) die("usage: clamux rename <name> <new-name>");
      must(await renameSession(rest[0], rest[1]));
      return void console.log(`renamed '${rest[0]}' to '${rest[1]}'`);
    }
    case "forget": {
      if (!rest[0]) die("usage: clamux forget <name>");
      must(forgetSession(rest[0]));
      return void console.log(`forgot '${rest[0]}'`);
    }
    case "group":
      return group(rest, claudeArgs);
    case "account":
      return account(rest);
    case "config": {
      const [key, value] = rest;
      if (key === undefined) {
        const c = readConfig();
        return void console.log(`skip-permissions  ${c.skipPermissions ? "on" : "off"}`);
      }
      if (key !== "skip-permissions" || (value !== "on" && value !== "off")) die("usage: clamux config skip-permissions on|off");
      writeConfig({ skipPermissions: value === "on" });
      return void console.log(value === "on"
        ? "Claude Code, Codex and Antigravity CLI will skip tool approval prompts on the next start or resume. Codex keeps its sandbox."
        : "Claude Code, Codex and Antigravity CLI will use their own permission settings on the next start or resume.");
    }
    case "stats": {
      const { runStats } = await import("./usage/commands.js");
      return runStats(rest);
    }
    case "card": {
      const { runCard } = await import("./usage/commands.js");
      return runCard(rest);
    }
    case "profile": {
      const { runProfile } = await import("./usage/commands.js");
      return runProfile(rest);
    }
    case "handoff": {
      const { runHandoff } = await import("./usage/commands.js");
      return runHandoff(rest);
    }
    case "diagram": {
      const { runDiagram } = await import("./usage/commands.js");
      return runDiagram(rest);
    }
    case "pipeline": {
      const { runPipeline } = await import("./pipeline/cli.js");
      return runPipeline(rest);
    }
    case "clean": {
      const stale = cleanStale();
      return void console.log(`removed ${stale.length} stale status file(s)`);
    }
    default:
      die(`unknown command '${cmd}'\n\n${HELP}`);
  }
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
