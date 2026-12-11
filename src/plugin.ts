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
2. Print the diagram in a \`\`\`text block: at most 78 columns, 45 lines and 10 boxes. It must read at a glance:
   - Every box has the same inside layout: a header line "[n] name" (file, route, table or component, with what it
     is in parentheses when the name does not say it), a divider line, then a body of up to 5 lines.
   - Body: one fact per line, each starting with "- " (what it does, the rule it applies, what it writes, how it
     fails). Never two facts on one line joined by "·", "+" or commas. A line too long: shorten it or continue
     it on the next line indented two spaces; never break a word or a name.
   - Nothing beside a box: notes, error answers and results go in the body or on a connector label.
   - Lay the boxes out on a grid: the main flow top to bottom, one box per row; side by side only for a branch, at
     most two per row. Between rows, a connector (┬ or ┯ on the box edge, │, then ▼) with a short label to its
     right; ──▶ / ◀── between boxes on the same row.
   - New: heavy borders (┏━┓ ┃ ┣━┫ ┗━┛). Changed: dashed (┌╌╌┐ ╎ ├╌╌┤ └╌╌┘). Already there: light (┌─┐ │ ├─┤ └─┘).
     One space of padding inside; every line of a box has the same width, and boxes in a column share it. Check it.
   - More than 10 boxes: split it into two diagrams, each within the same limits.
   Example of the shape (not of the content):
         ┌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┐
         ╎ [1] userRateLimit.ts (middleware)    ╎
         ├╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┤
         ╎ - limite por usuário e IP            ╎
         ╎ - chama registrar() a cada request   ╎
         └╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┬╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┘
                             │ registrar(chamada)
                             ▼
         ┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
         ┃ [2] userRateLimitRotas.ts            ┃
         ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
         ┃ - Map por usuário, método e rota     ┃
         ┃ - grava a cada 30 s ou 500 pares     ┃
         ┃ - erro no flush: loga e segue        ┃
         ┗━━━━━━━━━━━━━━━━━━━┯━━━━━━━━━━━━━━━━━━┛
                             │ lote a cada 30 s
                             ▼
         ┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
         ┃ [3] tabela rate_limit_rota           ┃
         ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
         ┃ - 1 linha por usuário + rota         ┃
         ┃ - total, ultimo_acesso               ┃
         ┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
   Under the block, outside it: one legend line, and one line "Decision: ..." with the main design decision and why.
3. Draw the flow when the work is a flow (request → handler → storage), the architecture when it is structural;
   when both matter, draw them as two separate text blocks, flow first, each within the same limits.
4. Save it to docs/diagrams/<YYYY-MM-DD>-<short-topic>.md in the project (create the folder): a title, the text
   diagram, the same boxes and numbers as a \`\`\`mermaid block (the name and up to two short lines per node), the
   legend and the decision line.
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
