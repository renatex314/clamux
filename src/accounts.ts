import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Agent } from "./saved.js";
import { HOME_DIR } from "./paths.js";

/**
 * A Claude Code account is a Claude Code config directory (`CLAUDE_CONFIG_DIR`): it holds that account's login,
 * `.claude.json` and conversations. Sessions without an account use the default one (`~/.claude`).
 */
export interface Account {
  /** Absent in legacy Claude registrations. */
  agent?: Agent;
  dir: string;
}

const ACCOUNTS = path.join(HOME_DIR, "accounts.json");

/** Where `clamux account add` puts a new account's config directory. */
export const newAccountDir = (name: string) => path.join(HOME_DIR, "accounts", name);

export function readAccounts(): Record<string, Account> {
  try {
    const v = JSON.parse(fs.readFileSync(ACCOUNTS, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Account>) : {};
  } catch {
    return {};
  }
}

export function writeAccounts(accounts: Record<string, Account>): void {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  const tmp = `${ACCOUNTS}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(accounts, null, 2));
  fs.renameSync(tmp, ACCOUNTS);
}

/** Whether two paths name the same directory (case-insensitively on Windows). */
export const sameDir = (a: string, b: string) =>
  process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

/** The registered Claude account whose config directory is `dir`, if any. */
export function accountOfDir(dir: string, accounts = readAccounts()): string | undefined {
  for (const [name, a] of Object.entries(accounts)) if ((!a.agent || a.agent === "claude") && sameDir(a.dir, dir)) return name;
  return undefined;
}

/**
 * `CLAUDE_CONFIG_DIR` when it is the user's own setting, not one a clamux account put there. A session on an account
 * runs with `CLAUDE_CONFIG_DIR=<account dir>`, and so does everything started inside it (its MCP servers, the status
 * line, `clamux` commands its agent runs): taken at face value there, the default login would be that account.
 */
function ownConfigDir(): string | undefined {
  const env = process.env.CLAUDE_CONFIG_DIR;
  return env && !accountOfDir(env) ? env : undefined;
}

/** The config directory Claude Code uses when no account is chosen. */
export const defaultClaudeDir = () => ownConfigDir() || path.join(os.homedir(), ".claude");

/** Whether `dir` is the default login's config directory. */
export const isDefaultDir = (dir: string) => sameDir(dir, defaultClaudeDir());

/** Claude Code's global state file for a config directory (`~/.claude.json` for the default one). */
export function stateFile(dir: string | null): string {
  if (dir) return path.join(dir, ".claude.json");
  const own = ownConfigDir();
  return own ? path.join(own, ".claude.json") : path.join(os.homedir(), ".claude.json");
}

function readState(dir: string | null): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(stateFile(dir), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The email the account is logged in with, as Claude Code recorded it; null if it never logged in. */
export function accountEmail(dir: string | null): string | null {
  const acct = readState(dir)?.oauthAccount as { emailAddress?: unknown } | undefined;
  return typeof acct?.emailAddress === "string" ? acct.emailAddress : null;
}

/** What a new account shares with the default one: settings and customizations, never the login or history. */
const SHARED = ["settings.json", "CLAUDE.md", "keybindings.json", "skills", "agents", "commands", "output-styles", "plugins"];

/**
 * Links the default account's settings, CLAUDE.md, skills, agents, commands and plugins into `dir`, and copies its
 * user-scope MCP servers, so a new account works like the default one. Returns what was shared.
 */
export function shareDefaults(dir: string): string[] {
  const from = defaultClaudeDir();
  const shared: string[] = [];
  for (const item of SHARED) {
    const src = path.join(from, item);
    const dst = path.join(dir, item);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      // Directories as junctions on Windows, which need no special privileges.
      fs.symlinkSync(src, dst, fs.statSync(src).isDirectory() ? "junction" : "file");
      shared.push(item);
    } catch {
      // Windows without Developer Mode cannot link files; copy those instead.
      if (fs.statSync(src).isFile()) {
        fs.copyFileSync(src, dst);
        shared.push(item);
      }
    }
  }
  const mcpServers = readState(null)?.mcpServers;
  if (mcpServers && typeof mcpServers === "object" && Object.keys(mcpServers).length && !fs.existsSync(stateFile(dir))) {
    fs.writeFileSync(stateFile(dir), JSON.stringify({ mcpServers }, null, 2));
    shared.push("MCP servers");
  }
  return shared;
}

/** Select a login in the child only. Google ADC profiles are managed by gcloud. */
export function accountEnv(agent: Agent, dir: string): Record<string, string> {
  if (agent === "codex") return { CODEX_HOME: dir };
  if (agent === "agy") return {
    AGY_ADC_AUTH: "true", CLOUDSDK_CONFIG: dir,
    GOOGLE_APPLICATION_CREDENTIALS: path.join(dir, "application_default_credentials.json"),
  };
  return { CLAUDE_CONFIG_DIR: dir };
}
