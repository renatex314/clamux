import fs from "node:fs";
import { readConfig } from "./config.js";
import { readGroups, type HandoffPolicy } from "./groups.js";

/** Context size from which a handoff is suggested when nothing says otherwise. */
export const DEFAULT_HANDOFF_AT = 120_000;

/** The handoff policy for a session's group: the group's own settings over the global default (`config.handoff`). */
export function handoffPolicyFor(group: string | null | undefined): HandoffPolicy & { at: number } {
  const g = group ? readGroups()[group]?.handoff : undefined;
  const p = { ...readConfig().handoff, ...g };
  return { ...p, at: p.at ?? DEFAULT_HANDOFF_AT };
}

/**
 * Tokens in context at the conversation's first reply: what it started with (system prompt, tools, CLAUDE.md files,
 * a handoff document). Null when the transcript has no reply yet or cannot be read.
 */
export function startingContext(transcriptPath: string | null | undefined): number | null {
  if (!transcriptPath) return null;
  let fd: number | null = null;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const chunk = Buffer.alloc(1 << 20);
    let rest = "";
    // The first reply comes early, after the prompt snapshots: a few MB at most.
    for (let pos = 0; pos < 16 << 20; ) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      pos += n;
      const lines = (rest + chunk.toString("utf8", 0, n)).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;
        let o: { type?: string; isSidechain?: boolean; message?: { usage?: Record<string, number> } };
        try {
          o = JSON.parse(line) as typeof o;
        } catch {
          continue;
        }
        const u = o.type === "assistant" && !o.isSidechain ? o.message?.usage : undefined;
        if (u) return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      }
    }
  } catch {
    // unknown
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return null;
}

/**
 * Whether the conversation grew enough since it started for a handoff to pay: a new conversation starts from about
 * the same point (system prompt, tools, CLAUDE.md files), so one that only carries that would hand off over and over.
 */
export function grewSinceStart(ctx: number, at: number, transcriptPath: string | null | undefined, initialCtx?: number): boolean {
  return ctx - (initialCtx ?? startingContext(transcriptPath) ?? 0) >= at / 4;
}
