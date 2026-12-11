# Usage metrics, limits and economy

Status: implemented on `feat/usage-metrics`. Everything stays in the terminal: dashboard tabs, a status line in
clamux sessions, slash commands from a Claude Code plugin, CLI and MCP. No web page.

## Sources

- **Transcripts** (`<config dir>/projects/*/*.jsonl` and `*/<session>/subagents/*.jsonl`, the default login and every
  account). `src/usage/scan.ts` keeps an incremental index in `~/.clamux/usage/index.json` (byte offsets per file,
  per-day aggregates, a per-request context series). Requests are deduplicated by `message.id` + `requestId`: Claude
  Code writes one line per content block with the same usage. Files untouched for 120 days are skipped.
- **Status line input** of clamux sessions: `rate_limits.five_hour` / `seven_day` (percent used, reset time),
  context window, cost. Recorded per account in `~/.clamux/usage/limits/<account>.jsonl` (only on change, or every
  10 min) and per session in `~/.clamux/usage/live/<name>.json`. The limits exist nowhere else locally.
- **Prices** (`src/usage/pricing.ts`): API list prices, so a subscription's usage can be compared across models and
  tools. Cache writes 1.25× input (5 min) / 2× (1 h), reads 0.1×. Haiku 5.5 has a higher rate above 100K prompt
  tokens. Unknown models are priced as Sonnet.

## Projection of a limit window

`projectWindow`: the slope of the last hour when the snapshots cover at least 10 minutes of it, else the average
since the window began; projected to the reset. `fullAt` is when it reaches 100% before the reset. A window whose
reset has passed is `expired` (shown as "reset since last seen").

## Where the limit goes (economy)

Each main-conversation request's cost is split into: fixed context (the size of the conversation's first prompt:
system prompt, tools, MCP tool lists, skills, CLAUDE.md, memory), tool results still in context (tool_result
characters / 3.5, reset at a compaction or when the context drops by half), the rest of the conversation, cache
writes (and those after more than 5 minutes idle: the whole context written again), and output. Subagents count in
the cost but not in this split.

The handoff estimate replays each conversation's context series with a handoff at the threshold (new context 15k,
handoff cost: the document's output ~3k), weights cache reads 0.1, writes 1.25, output 5.

## Optimizations

| | Default | Where |
|---|---|---|
| Handoff: suggest above 120k (status line hint), `auto` after a turn ends above the threshold, `idle` after >5.5 min idle above half of it | suggest | group `handoff`, else `config.handoff` |
| Context profile: only some MCP servers (`--strict-mcp-config --mcp-config`), some plugins off (`enabledPlugins` in the session's settings) | all | group `profile` |
| Effort (`--effort`) | none | group `effort` |
| Re-read warning (PreToolUse on Read adds context) | on | `config.economy.rereadWarn` |
| Cut Bash output over 20k chars to the first and last 60 lines (PostToolUse `updatedToolOutput`), full output in a file | off | `config.economy.trimBash`, `trimAt` |
| Diagram at the end of a turn that edited files (Stop hook `decision: block`, once) | off | `clamux diagram auto on <name>` |
| Skill: read answers, not screens | on | `clamux setup` |

## Handoff

1. `prepareHandoff`: the session must be a live, idle Claude Code session. clamux sends a prompt asking it to write
   `~/.clamux/handoff/<name>/<gen>.md` (Goal, Decisions, Files, State, Next, Notes) and reply "ok".
2. The user sees the document (CLI, dashboard) and confirms. `--auto` (the host's watcher) does not ask.
3. `finishHandoff`: writes `pending.json`, types `/clear`. The SessionStart hook (`source: "clear"`) consumes the
   pending file, records the history, moves the saved record to the new conversation id and generation, and returns
   the document as `additionalContext`, with a `systemMessage` the user sees. Then `/model <m>` if asked, and a
   first prompt (`RESUME_PROMPT`) asking the new conversation to say in a few lines where it picks up: without it the
   screen shows only a cleared session, which looks like the handoff did nothing.

From inside the session (`/clamux:handoff`) the command spawns a detached `clamux handoff <name> --yes --wait-idle`
that starts once the current turn ends.

## Plugin

`src/plugin.ts` generates a one-plugin marketplace. `clamux setup` writes it to `~/.clamux/plugin` with the command
of the install that ran setup, then `claude plugin marketplace add` + `claude plugin install clamux@clamux`;
`setup --remove` uninstalls both. The repository has the same files with a bare `clamux` (`.claude-plugin/`,
`plugin/`) for installing from GitHub. Regenerate them with
`node -e 'import("./dist/usage.js").then(m => m.writePlugin(".", ["clamux"], require("./package.json").version))'`.

A plugin cannot set a status line, so it comes from the per-session `--settings` file clamux already passes.

## Not done / to verify with a real subscription

- There is no weekly Opus limit in the status line input any more; only the 5-hour and weekly windows are shown.
- Whether `enabledPlugins: { id: false }` in a `--settings` file disables a plugin installed at user scope, and how
  `--strict-mcp-config` interacts with plugin-provided MCP servers and claude.ai connectors.
- How a plan weighs cache reads against its limit is not public: the "where it goes" shares are at API prices.
