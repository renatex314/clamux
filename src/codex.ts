import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop", "Interrupt", "SessionEnd"];

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Each event can have multiple matcher groups. Only replace our own standalone command. */
export function updateCodexHooks(command: string, remove = false, home = codexHome()): boolean {
  const target = path.join(home, "hooks.json");
  const file = fs.existsSync(target) ? fs.realpathSync(target) : target;
  let root: unknown = {};
  try {
    root = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e instanceof SyntaxError) throw new Error(`${file} is not valid JSON`);
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (!object(root) || (root.hooks !== undefined && !object(root.hooks))) throw new Error(`invalid hooks in ${file}`);
  const before = JSON.stringify(root);
  const hooks = root.hooks ?? {};
  for (const event of events) {
    const groups = hooks[event] === undefined ? [] : hooks[event];
    if (!Array.isArray(groups)) throw new Error(`invalid ${event} hooks in ${file}`);
    const kept = groups.filter((g: unknown) => {
      if (!object(g) || !Array.isArray(g.hooks) || g.hooks.length !== 1) return true;
      const h = g.hooks[0];
      return !object(h) || h.type !== "command" || h.command !== command;
    });
    if (!remove) kept.push({ hooks: [{ type: "command", command }] });
    if (kept.length) hooks[event] = kept;
    else if (groups.length) delete hooks[event];
  }
  if (Object.keys(hooks).length) root.hooks = hooks;
  else if (remove && JSON.stringify(root) !== before) delete root.hooks;
  if (JSON.stringify(root) === before) return false;
  if (Object.keys(root).length === 0) fs.unlinkSync(file);
  else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(root, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  return true;
}

/** Local rollouts are partitioned by date. Only read the metadata at the head of the matching file. */
export function findCodexSession(id: string, home = codexHome()): { transcriptPath: string; cwd: string | null } | null {
  const dir = path.join(home, "sessions");
  if (!fs.existsSync(dir)) return null;
  const suffix = `-${id.toLowerCase()}.jsonl`;
  for (const name of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(suffix) || !path.basename(name).startsWith("rollout-")) continue;
    const transcriptPath = path.join(dir, name);
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.alloc(256 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const cwd = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(buf.toString("utf8", 0, n).split("\n", 1)[0] ?? "")?.[1];
      return { transcriptPath, cwd: cwd ? JSON.parse(cwd) as string : null };
    } finally {
      fs.closeSync(fd);
    }
  }
  return null;
}
