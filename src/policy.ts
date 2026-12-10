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
