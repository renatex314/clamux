import fs from "node:fs";
import path from "node:path";

/**
 * The clamux plugin for Claude Code: slash commands that show clamux's status inside a session, draw diagrams of
 * what was built, and start a handoff. It is a marketplace of one plugin. `clamux setup` writes it under
 * ~/.clamux/plugin with the command that runs this very install, then installs it; the same files, with a bare
 * `clamux` command, are in the repository (`.claude-plugin/` and `plugin/`), for installing from GitHub.
 */

export const MARKETPLACE = "clamux";
export const PLUGIN = "clamux";

/** Shell words of the clamux command, e.g. ["clamux"] or ["node", "/abs/dist/cli.js"]. */
function cmdLine(cmd: string[]): string {
  return cmd.map((w) => (/[\s"]/.test(w) ? `"${w.replace(/\\/g, "/")}"` : w.replace(/\\/g, "/"))).join(" ");
}

/** Claude Code's permission pattern for running the clamux command with a subcommand. */
function allow(cmd: string[], sub: string): string {
  return `Bash(${cmdLine(cmd)} ${sub}:*)`;
}

export function pluginFiles(cmd: string[], version: string): Record<string, string> {
  const c = cmdLine(cmd);
  return {
    ".claude-plugin/marketplace.json": JSON.stringify({
      name: MARKETPLACE,
      owner: { name: "renatex314" },
      metadata: { description: "clamux: run many Claude Code sessions, and see their usage and limits from inside them" },
      plugins: [{
        name: PLUGIN,
        source: "./plugin",
        description: "Usage limits, context and cost of this session and the others; diagrams of what was built; handoff to a fresh conversation.",
      }],
    }, null, 2) + "\n",
    "plugin/.claude-plugin/plugin.json": JSON.stringify({
      name: PLUGIN,
      version,
      description: "clamux inside Claude Code: /clamux:status, /clamux:stats, /clamux:diagram, /clamux:handoff",
      author: { name: "renatex314" },
      homepage: "https://github.com/renatex314/clamux",
    }, null, 2) + "\n",
    "plugin/commands/status.md": `---
description: clamux status - usage limits with their projection, this session's context and cost, the other sessions
allowed-tools: ${allow(cmd, "card")}
---
!\`${c} card\`

Show the card above to the user exactly as it is, in a \`\`\`text block. Add nothing before or after it.
`,
    "plugin/commands/stats.md": `---
description: clamux usage report - limits, cost per day, project, model and tool, and where the limit goes
argument-hint: "[--days N] [-A account] [-g group]"
allowed-tools: ${allow(cmd, "stats")}
---
!\`${c} stats $ARGUMENTS\`

Show the report above to the user exactly as it is, in a \`\`\`text block. Then, in at most three short lines, point out
what stands out (a limit close to running out, one project or model taking most of the cost, a large share of fixed
context or tool results) and the clamux setting that helps, if any. Do not repeat numbers already shown.
`,
    "plugin/commands/diagram.md": `---
description: Draw what was built in this session - flow and architecture - as a terminal diagram, saved with a Mermaid version
argument-hint: "[turn | auto on | auto off]"
allowed-tools: ${allow(cmd, "diagram")}, Bash(git diff:*), Bash(git status:*), Write
---
Arguments: "$ARGUMENTS"

If the arguments are "auto on" or "auto off", run \`${c} diagram $ARGUMENTS\`, report its answer in one line and stop.

Otherwise draw what was developed in this conversation (only the last turn if the arguments say "turn"):

1. Work from what you changed and already know. Use git diff / git status if that helps; do not re-read whole files
   you already have in context.
2. Print the diagram in a \`\`\`text block that fits an 80-column terminal: at most 78 columns and 40 lines.
   Boxes for routes, modules, functions and data; arrows for calls and data flow (──▶, ▼) with a short label.
   Mark what is new with heavy borders (┏━┓ ┃ ┗━┛), what changed with dashed borders (┌╌╌┐ ╎ └╌╌┘) and what
   already existed with light ones (┌─┐ │ └─┘). Keep labels inside boxes short (wrap them over two lines rather
   than widen the box), stack boxes vertically when a row would get too wide, and put notes under a box, not
   beside it. Under the block: one legend line, and one line "Decision: ..." with the main design decision and why.
3. Draw the flow when the work is a flow (request → handler → storage), the architecture when it is structural;
   when both matter, draw them as two separate text blocks, flow first, each within the same limits.
4. Save it to docs/diagrams/<YYYY-MM-DD>-<short-topic>.md in the project (create the folder): a title, the text
   diagram, the same diagram as a \`\`\`mermaid block, and the decision line.
5. End with one line: the path of the file.
`,
    "plugin/commands/handoff.md": `---
description: Continue this conversation in a fresh one, from a handoff document it writes (later turns get much cheaper)
argument-hint: "[model to continue with, e.g. sonnet]"
allowed-tools: ${allow(cmd, "handoff")}
---
!\`${c} handoff --detach $ARGUMENTS\`

Tell the user, in one line, what the output above says. Do nothing else in this reply: the handoff starts when it ends.
`,
  };
}

export function writePlugin(dir: string, cmd: string[], version: string): void {
  for (const [rel, text] of Object.entries(pluginFiles(cmd, version))) {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
}
