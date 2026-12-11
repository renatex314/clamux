import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUN_DIR, USAGE_DIR } from "../paths.js";

/**
 * Context profiles: which MCP servers and plugins a group's sessions load. Every MCP tool list and every skill
 * description is part of the fixed context that each request re-reads, so leaving out what a group never uses
 * makes all of its requests lighter.
 *
 * MCP servers are limited with `claude --strict-mcp-config --mcp-config <file>`: the file lists only the allowed
 * servers, copied from the account's own configuration. Plugins are turned off through the session's --settings.
 */

export interface McpEntry { name: string; scope: "user" | "local" | "project"; config: Record<string, unknown> }

/** Claude Code's state file for a config directory: `~/.claude.json` for the default `~/.claude`. */
function stateFile(configDir: string): string {
  const def = path.join(os.homedir(), ".claude");
  return path.resolve(configDir) === path.resolve(def) && !process.env.CLAUDE_CONFIG_DIR
    ? path.join(os.homedir(), ".claude.json")
    : path.join(configDir, ".claude.json");
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const asServers = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Record<string, unknown>>) : {});

/** MCP servers configured for an account, in the scopes Claude Code reads for a project directory. */
export function mcpServers(configDir: string, cwd?: string): McpEntry[] {
  const out = new Map<string, McpEntry>();
  const state = readJson(stateFile(configDir));
  for (const [name, config] of Object.entries(asServers(state?.mcpServers))) out.set(name, { name, scope: "user", config });
  if (cwd) {
    const projects = asServers(state?.projects);
    const local = asServers((projects[path.resolve(cwd)] ?? projects[path.resolve(cwd).replace(/\\/g, "/")])?.mcpServers);
    for (const [name, config] of Object.entries(local)) out.set(name, { name, scope: "local", config });
    // Like Claude Code, read the .mcp.json of the directory and of each parent; the closest one wins.
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      const project = readJson(path.join(dir, ".mcp.json"));
      for (const [name, config] of Object.entries(asServers(project?.mcpServers))) {
        if (!out.has(name)) out.set(name, { name, scope: "project", config });
      }
      if (path.dirname(dir) === dir) break;
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Writes the MCP config a profile allows for one session; returns its path. Unknown names are left out. */
export function writeMcpConfig(name: string, allowed: string[], configDir: string, cwd: string): string {
  const keep = new Set(allowed);
  const servers: Record<string, Record<string, unknown>> = {};
  for (const s of mcpServers(configDir, cwd)) if (keep.has(s.name)) servers[s.name] = s.config;
  const file = path.join(RUN_DIR, "settings", `${name}.mcp.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2));
  return file;
}

export interface PluginEntry { id: string; installPath: string | null; enabled: boolean }

/** Plugins installed for an account and whether its settings turn them on. */
export function installedPlugins(configDir: string): PluginEntry[] {
  const inst = readJson(path.join(configDir, "plugins", "installed_plugins.json"));
  const settings = readJson(path.join(configDir, "settings.json"));
  const enabled = (settings?.enabledPlugins ?? {}) as Record<string, unknown>;
  const plugins = (inst?.plugins ?? {}) as Record<string, Array<{ installPath?: string }>>;
  return Object.entries(plugins).map(([id, entries]) => ({
    id, installPath: entries.find((e) => typeof e.installPath === "string")?.installPath ?? null, enabled: enabled[id] === true,
  })).sort((a, b) => a.id.localeCompare(b.id));
}

/** Rough tokens a plugin adds to every request: the names and descriptions of its skills, commands and agents. */
export function pluginTokens(installPath: string): number {
  let chars = 0;
  const visit = (dir: string, depth: number) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4 && e.name !== "node_modules" && !e.name.startsWith(".")) visit(p, depth + 1);
      else if (e.isFile() && e.name.endsWith(".md") && /(^|[\\/])(skills|commands|agents)([\\/]|$)/.test(path.relative(installPath, p))) {
        try {
          const head = fs.readFileSync(p, "utf8").slice(0, 4000);
          const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
          const desc = fm ? /description:\s*(.*)/.exec(fm[1] ?? "")?.[1] ?? "" : "";
          chars += e.name.length + desc.length + 20;
        } catch {
          // unreadable: skip
        }
      }
    }
  };
  visit(installPath, 0);
  return Math.round(chars / 3.5);
}

export interface Measured { kind: "mcp" | "plugin"; name: string; tokens: number | null; note: string }

/**
 * Measures what each MCP server and plugin adds to the context: MCP servers are started and asked for their tool
 * list (`tools/list`), whose JSON is what Claude Code puts in the prompt. Servers that need a login or do not
 * answer within `timeoutMs` are reported without a number.
 */
export async function measureProfile(configDir: string, cwd: string, timeoutMs = 20_000): Promise<Measured[]> {
  const out: Measured[] = [];
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  await Promise.all(mcpServers(configDir, cwd).map(async (s) => {
    const c = s.config as { type?: string; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> };
    const client = new Client({ name: "clamux-measure", version: "1" });
    let timer: NodeJS.Timeout | undefined;
    try {
      const transport = c.command
        ? new StdioClientTransport({
          command: c.command, args: c.args ?? [], cwd,
          env: { ...(process.env as Record<string, string>), ...(c.env ?? {}) }, stderr: "ignore",
        })
        : c.url ? new StreamableHTTPClientTransport(new URL(c.url), { requestInit: { headers: c.headers ?? {} } }) : null;
      if (!transport) { out.push({ kind: "mcp", name: s.name, tokens: null, note: "unknown server type" }); return; }
      const work = (async () => {
        await client.connect(transport);
        const r = await client.listTools();
        return r.tools;
      })();
      const tools = await Promise.race([
        work,
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("no answer")), timeoutMs); }),
      ]);
      out.push({ kind: "mcp", name: s.name, tokens: Math.round(JSON.stringify(tools).length / 3.5), note: `${tools.length} tools` });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      out.push({ kind: "mcp", name: s.name, tokens: null, note: /401|auth/i.test(msg) ? "needs a login" : msg.slice(0, 60) });
    } finally {
      if (timer) clearTimeout(timer);
      await client.close().catch(() => {});
    }
  }));
  for (const p of installedPlugins(configDir)) {
    if (!p.enabled) continue;
    out.push({ kind: "plugin", name: p.id, tokens: p.installPath ? pluginTokens(p.installPath) : null, note: "skills, commands and agents" });
  }
  return out.sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1));
}

const MEASURE_FILE = (configDir: string) => path.join(USAGE_DIR, `profile-${Buffer.from(path.resolve(configDir)).toString("base64url").slice(0, 40)}.json`);

export function saveMeasure(configDir: string, cwd: string, m: Measured[]): void {
  const file = MEASURE_FILE(configDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ t: Date.now(), cwd, items: m }));
}

export function readMeasure(configDir: string): { t: number; cwd: string; items: Measured[] } | null {
  try {
    return JSON.parse(fs.readFileSync(MEASURE_FILE(configDir), "utf8")) as { t: number; cwd: string; items: Measured[] };
  } catch {
    return null;
  }
}
