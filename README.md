<div align="center">

<img src="docs/images/logo.svg" alt="clamux logo: a wormhole seen from the side" width="128">

# clamux

**Run a fleet of Claude Code sessions from one terminal, and drive them from your own code.**

A terminal dashboard, CLI, TypeScript SDK and MCP server for running many Claude Code, Codex and Antigravity CLI (`agy` / Gemini) sessions side by side, and seeing at a glance which ones are working, idle, or waiting for you.

[![npm](https://img.shields.io/npm/v/@renatex314/clamux?color=cb3837&logo=npm)](https://www.npmjs.com/package/@renatex314/clamux)
[![node](https://img.shields.io/node/v/@renatex314/clamux?color=339933&logo=nodedotjs&logoColor=white)](https://nodejs.org)
![platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-555)
[![license](https://img.shields.io/npm/l/@renatex314/clamux?color=blue)](LICENSE)

[Quick start](#quick-start) · [Dashboard](#dashboard) · [Groups](#groups) · [Accounts](#accounts) · [Pipelines](#pipelines) · [CLI](#cli) · [SDK](#sdk) · [MCP server](#mcp-server)

<img src="docs/images/dashboard.png" alt="The clamux dashboard: the sessions, metrics, economy and pipeline tabs; sessions grouped into backend and frontend, one working, one waiting for permission, with a live preview of the selected session" width="900">

</div>

## Features

- **Live status for every session**: `working` (and on which tool), `idle`, `waiting` for you, `ended`. It comes from Claude Code's lifecycle hooks, not from scraping the screen. Replies you haven't looked at yet stand out as `unread`, and a session waiting on another one shows as `working`.
- **A dashboard with a live preview** of the selected session. Attach to any session with `Enter`, detach with `Ctrl-b d`, or send keys and prompts without leaving the list.
- **Sessions outlive your terminal.** Each one runs in its own background process. Close the dashboard, reboot, or crash, and `resume` continues the same conversation.
- **Groups** with defaults for new sessions: the folder they start in, notifications, agent, arguments, and account.
- **Several agent accounts** side by side, e.g. personal and work subscriptions, each session under the one you pick.
- **Desktop notifications** when a session finishes or needs your permission.
- **Usage limits and cost, in the terminal**: how much of the 5-hour and weekly limits each account has used and when it runs out at the current pace, cost per day, project, model and tool, and where the limit goes. In the dashboard, in a status line inside every clamux session, and as `/clamux:status`.
- **Ways to spend less of the limit**: a handoff that moves a long conversation into a fresh one, context profiles that load fewer MCP servers and plugins per group, warnings for files read twice, and long command output cut down.
- **Diagrams of what was built**: `/clamux:diagram` draws the flow and architecture of what a session changed, in the terminal, and saves it with a Mermaid version.
- **Pipelines**: queue a task and agents implement it, your checks run, a second agent reviews it, and it waits for your approval before merging. You define the pipelines in YAML.
- **A typed SDK**: `ask()` a session something and get Claude's reply as plain text, or `watch()` every state change.
- **An MCP server**, so Claude Code itself can start sessions and delegate work to them.
- **Claude Code, Codex and Antigravity CLI** (`agy`), natively on macOS, Linux and Windows. No tmux needed.

## Quick start

```bash
npm install -g @renatex314/clamux
clamux                                  # open the dashboard, press n for a new session
```

Or from the command line:

```bash
clamux new api ~/code/api -d            # start a session in the background
clamux send api "add pagination to GET /orders"
clamux ls                               # what is everyone doing?
clamux attach api                       # jump in (Ctrl-b d to leave)
```

Requires Node 20+ and `claude`, `codex` or `agy` on your PATH. For the SDK, add it to your project instead: `npm install @renatex314/clamux`.

## Codex CLI

Sign in to Codex first. Run `clamux setup` to register the MCP server, install the usage skill under `~/.agents/skills/clamux`, and add status hooks. You can use Codex without installing Claude.

In Codex, open [`/hooks`](https://developers.openai.com/codex/hooks/), review the clamux commands and trust them, then restart Codex. Until the hooks are trusted, clamux can show a session as `starting` and miss replies. Starting a Codex session also installs the hooks if you skipped setup. They live alongside existing entries in `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`). Run `clamux setup --remove` to remove the integration.

```bash
clamux new review -a codex              # attach to an interactive Codex session
clamux new fix -a codex -d -- -m MODEL  # pass Codex options after --
clamux group set backend -a codex
clamux clone review experiment -d       # fork after the first prompt
clamux new previous -a codex -s <uuid>  # import a local Codex conversation
```

In the SDK use `cx.create("review", { agent: "codex" })`. In MCP pass `agent: "codex"` to `create_session`. Saved sessions use `codex resume`. Import by UUID looks for a rollout under `$CODEX_HOME/sessions` and reads its working directory.

Claude remains the default. Codex keeps its own sandbox, approvals and login. All three agents support named accounts, usage reports and handoff. The Claude plugin commands apply only to Claude.

## Dashboard

`clamux` with no arguments opens the dashboard: sessions on the left (grouped, with their state and how long they have been in it), and a live preview of the selected one on the right.

<details>
<summary><b>Keys</b></summary>

| Key | Action |
|---|---|
| `↑` `↓` / `j` `k` | select a session or a group |
| `Enter` | attach to it; press `Ctrl-b` then `d` to detach and come back to the dashboard. On a group: fold or unfold it (remembered the next time the dashboard opens) |
| `Tab` | switch between the sessions, [metrics and economy](#usage-limits-and-economy) tabs |
| `h` | hand off the selected session to a fresh conversation (see [Handoff](#handoff)) |
| `v` | show the diagrams of the selected session (`docs/diagrams/` in its folder, newest first): `↑` `↓` / `PgUp` `PgDn` scroll, `←` `→` pan wide ones, `f` full screen, `[` `]` older/newer |
| `n` | new session: asks for a name, then opens a folder picker (`↑` `↓` move, `Enter`/`→` open a folder, `Enter` on "✓ use this folder" picks it, `←`/`Backspace` go up, type to filter, or type a path starting with `/` or `~`); while typing the name, `Tab` cycles through `claude`, `codex` and `agy` and `↑` `↓` pick the [account](#accounts) |
| `u` | new session that continues an existing conversation: asks for a name, then a Claude or Codex session UUID (or an agy conversation id); it starts in the directory that conversation ran in |
| `i` | send keys: every key (`Esc`, `Ctrl-c`, arrows...) goes to the selected session while the dashboard stays on screen; `Ctrl-b` then `d` stops, `Ctrl-b` `Ctrl-b` sends a literal `Ctrl-b` |
| `s` | type a prompt into the selected session (asks first if it is busy) |
| `,` | rename the selected session; a running one keeps running |
| `C` | clone the selected session: a new session that starts with its conversation and then goes its own way (asks for a name; `Enter` takes `<name>-clone`) |
| paste / drop a file | goes into the selected session as a paste, without submitting it (then `i` or `Enter` to keep typing), the same as when attached |
| `r` | resume the selected session if it is not running |
| `x` | kill the selected session (it stays saved, so `r` brings it back) |
| `d` | delete the selected session and its saved record |
| `g` | new group: asks for a name, then the folder its sessions start in (`Tab` picks the agent), then whether they notify |
| `e` | edit the selected group (or the selected session's group) |
| `m` | move the selected session to another group, or out of its group |
| `d` on a group | delete the group; its sessions stay, without a group |
| `c` | remove leftover status entries |
| `q` | quit (sessions keep running) |

</details>

## Groups

Groups collect sessions under a heading and give the sessions created in them defaults: the folder they start in, whether they notify, the agent, and extra agent arguments. Press `n` with a group (or a session in it) selected, and the folder picker opens at the group's folder, so `Enter` takes it.

<p align="center"><img src="docs/images/groups.png" alt="Creating a session in the frontend group: the folder picker opens at the group's folder" width="820"></p>

```sh
clamux group set web --dir ~/projects/web --no-notify -- --model opus   # create, or change only the options given
clamux group set web -A work                                           # its sessions run under the `work` account
clamux group set web -a agy                                            # --no-dir / --no-args remove a default
clamux new api -g web -d                                               # starts in ~/projects/web, no notifications
clamux group move api other                                            # or `clamux group move api` to ungroup it
clamux group ls
clamux group rm web                                                    # its sessions keep running, ungrouped
```

Options you pass explicitly win over the group's, and changing a group only affects sessions created afterwards. Groups live in `~/.clamux/groups.json`; a session's group is kept in its saved record.

## Accounts

A session can use a named login. Use `-a` when registering the account. The session can infer the agent from `-A` when the group has no agent default. Choose a matching agent and account in the dashboard with Tab and the arrow keys. Existing accounts continue to use Claude.

```sh
clamux account add dev -a codex
clamux account login dev
clamux new review -A dev
clamux account add cloud -a agy
clamux account login cloud
clamux new build -A cloud
```

- **Codex** uses a separate `CODEX_HOME` and `codex login`. Review the clamux hooks in `/hooks` for each new home and restart. Forked sessions use the source account.
- **Antigravity** uses [Application Default Credentials](https://antigravity.google/docs/install/?tab=cli) for named accounts. Install the Google Cloud CLI and use an ADC-enabled Google Cloud project. Login runs `gcloud auth application-default login` with a separate `CLOUDSDK_CONFIG`. You can also register an existing gcloud configuration directory containing `application_default_credentials.json` with `--dir`. These profiles select Google credentials, while Antigravity settings and history remain shared. Sessions without a named account use the normal CLI login.
- **Claude Code** uses a separate `CLAUDE_CONFIG_DIR` with its own login, usage limits and history.

```sh
clamux account add work            # creates ~/.clamux/accounts/work
clamux account login work          # opens Claude Code in it: log in, then /exit
clamux new api ~/code/api -A work  # or pick it with ↑↓ in the dashboard, or set it on a group
clamux account ls                  # every account and who it is logged in as
```

A new Claude account shares your default one's `settings.json`, `CLAUDE.md`, skills, agents, commands and plugins (as links, so changes show up in both) and starts with a copy of its user-scope MCP servers; pass `--no-share` for a clean one. To use a config directory you already have, pass it with `--dir`. A session started from inside another one (its agent calling `create_session` through MCP, or a script it runs) gets the caller's account unless an account or a group with one is given; pass `account: ""` for the default login. A session keeps its account when it is resumed, and `-s <session id>` looks the conversation up in that account. `clamux account rm` only unregisters an account: its directory, with its login and conversations, stays on disk. Only Claude supplies a login email to the account list.

## Usage, limits and economy

The dashboard, `clamux stats`, SDK and MCP read local Claude transcripts, Codex rollouts and Antigravity transcripts. Filter by account with `-A` or by group with `-g`. Codex reports input, cached input and output tokens plus available 5-hour and weekly windows. Antigravity transcripts without usage metadata use a rough estimate of one token per four characters of conversation text. Estimated counts miss hidden context. JSON includes `estimatedTokens` and `unpricedTokens`. Dollar totals use standard API rates for supported models and exclude estimated counts and unpriced Codex or Antigravity models. See [OpenAI pricing](https://developers.openai.com/api/docs/pricing) and [Google pricing](https://ai.google.dev/gemini-api/docs/pricing).

For live [Antigravity model quotas](https://antigravity.google/docs/cli/commands/usage/), press `u` in Metrics or run `clamux stats --agy-quota` (optionally `-A cloud`). The SDK option is `agyQuota: true`, and the MCP option is `agy_quota: true`. Only an explicit quota refresh invokes `agy usage`. With no account filter, it checks the default Antigravity login.

**In the dashboard**, `Tab` opens:

- **metrics**: the 5-hour and weekly limits of each account (used, and projected to the reset at the current pace, with the time it runs out if it does), today's cost, tokens and cache use, cost per day, tokens by hour, the running sessions with their context and cost, cost by project, model and tool, a 7-day heatmap and the last active days. `←` `→` change the period (today, 7, 14, 30 days), `a` the account, `g` the group, `e` exports a CSV.
- **economy**: what the cost is made of (fixed context, tool results, conversation, cache writes, output), the tool results that weigh most, and the optimizations below with an estimate of what each saves on your own history. `space` turns them on and off, `p` edits context profiles, `m` measures what each MCP server and plugin adds.

**Inside Claude Code**, clamux sessions get a status line (from the per-session `--settings`, so your own sessions are untouched; your own `statusLine` command still runs, above it):

```
clamux api · opus-5-5 · ctx ███████░░░ 65% · $7.41  │  5h 40% ↻2h00 · week 41%  │  today $31.20
⇢ 130k in context: /clamux:handoff to continue lighter
```

`clamux setup` also installs a Claude Code plugin with `/clamux:status` (that card, with the other sessions), `/clamux:stats [--days N]`, `/clamux:diagram` and `/clamux:handoff`. From a terminal: `clamux stats [--days N] [-A account] [-g group] [--json]`, and the MCP tool `usage_summary`.

### Handoff

A handoff starts a fresh conversation under the same session name. The current agent summarizes its goal, decisions, files, state and next steps. You can review that document before continuing. Claude uses `/clear` and a startup hook. For Codex and Antigravity, clamux starts a second host with the same directory, account and group, sends it the summary, and waits for its first reply before retiring the original. Reattach after the switch if you were attached to the old host. A failed startup leaves the original running. Handoff documents and conversation IDs stay under `~/.clamux/handoff/<name>/`.

```sh
clamux handoff api                   # shows the estimate and the document, then asks
clamux handoff api --model sonnet    # choose a model supported by the session’s agent
clamux group set web --handoff-at 120k --handoff auto   # automatic: after a turn ends above 120k tokens
clamux group set web --handoff-idle  # also when a large session sits idle >5 min (its cache has expired)
```

`h` in the dashboard, `/clamux:handoff` inside Claude Code and the MCP tool `handoff_session` do the same. The default policy (`suggest`: only the status line hint) is set in the economy tab for sessions whose group sets none. An automatic handoff types into the session, so it only runs between turns.

### Context profiles and effort

Every MCP server's tool list, and every plugin's skills and commands, are re-read by every request. A group can load fewer of them, and run at a lower effort:

```sh
clamux group set docs --mcp github,linear        # only these MCP servers (--all-mcp: back to all)
clamux group set docs --disable-plugin big@market # repeatable (--all-plugins: back to all)
clamux group set docs --effort low               # passes --effort to claude (--no-effort removes it)
clamux profile ls                                # what is configured; `profile measure` counts their tokens
```

They apply to new sessions and the next start or handoff.

### Hooks that save tokens

Set in the economy tab (or `economy` in `~/.clamux/config.json`), for clamux sessions only:

- **Re-read warning** (on by default): when Claude reads a file it already read in the same conversation and the file has not changed, it is told the content is already in its context.
- **Cut long Bash output** (off by default): output over 20k characters keeps its first and last 60 lines; the whole of it goes to a file under `~/.clamux/usage/full/` that Claude can grep.
- **Automatic diagrams**: `clamux diagram auto on <session>` makes a turn that edited files end with a diagram of what it changed.

## Pipelines

A pipeline takes a task through a series of stages: agents that do the work, commands that check it, agents that review it, and you. Each task gets its own git worktree and branch (`pipeline/<task>`), so several run at once without touching your working copy. When you approve, the branch is merged into its base branch with a fast-forward. Nothing is pushed.

<p align="center"><img src="docs/images/pipeline.png" alt="The pipeline tab: three tasks in payments-api, two waiting for approval after implement, checks and review passed, one still being implemented" width="900"></p>

```bash
clamux pipeline new trust-preaccept --goal "Pre-accept the folder-trust prompt for allowlisted dirs" \
  --set acceptance="Allowlisted dir: the session starts without the prompt" \
  --set acceptance="Other dirs still show it" --set allowedPaths="src/**"
clamux pipeline run          # or: clamux pipeline start (in the background)
clamux pipeline ls
clamux pipeline show trust-preaccept
clamux pipeline diff trust-preaccept
clamux pipeline approve trust-preaccept                      # merge into the base branch
clamux pipeline reject trust-preaccept -m "keep host.ts as it was"   # back to the implementer with your note
clamux pipeline retry trust-preaccept -m "the API key is set now"    # a stopped task: same stage again, with your note
clamux pipeline answer trust-preaccept -m "1: a  2: b"       # when its agent asks you something (?)
```

The same is in the **pipeline** tab of the dashboard (`Tab` until you reach it). On top, a table of the tasks (by project when there is more than one): status, task, current stage, a progress bar (stages done out of the pipeline's), cost and age; on a narrow screen AGE and then COST give way. Below, the selected task in five tabs, picked with `1`–`5` or `[` `]`:

- **Summary**: what the task waits on you for (the human stage's question, the agent's questions, or why it stopped), in full; its inputs, account, pipeline, branch, base and cost; the scope flags; the newest stage output, and a live view of the stage at work.
- **Stages**: one per line, with outcome, round and time, and the checks of `run` stages under them.
- **Outputs**: the stages' summaries, one at a time (`←` `→`).
- **History**: everything the task went through.
- **Diff**: the changes on the task's branch (`d` opens it from anywhere).

What the agents write (summaries, questions, notes) is markdown, and is drawn as such: bold, italics, headings, lists with their markers and indentation, code in its own colour, links with their address, pipe tables aligned. A line break the agent wrote stays one, and so does a line's indentation. `clamux pipeline show` draws it the same way on a terminal; piped, redirected, with `NO_COLOR` or `TERM=dumb` it prints the raw text, for copying and scripts.

`↑` `↓` move in the table; `⏎` goes into the tab (`↑` `↓` choose a stage, `⏎` reads it) and `esc` comes back. In the texts, long lines wrap (`↑` `↓` `j` `k`, `space` and `PgUp`/`PgDn` scroll by screen rows); `w` turns the wrap off, then `←` `→` (`h` `l`) scroll sideways 8 columns at a time, `0` goes back to the first column and `$` to the last. In the diff, `[` `]` go to the previous/next file instead (`1`–`5` still change the tab). Keys for the task: `a` approve, `A` answer the agent's questions, `r` reject with a note, `R` retry (it asks for an optional note: `⏎` with none just retries), `t` attach to the stage's session, `x` delete; and `n` new task, `P` pipelines, `p` runner on/off. The key line shows only the ones the selected task's status takes.

**Built-in pipelines**: `code-change` (implement → checks → review → approve, the default), `single-agent`, `research` and `parallel` (two agents at once, then a review). `clamux pipeline pipelines` lists what a project can use and whether each one is valid.

**Your own pipelines** are YAML files in `.clamux/pipelines/` (the project's, versioned with it) or `~/.clamux/pipelines/` (yours, for every project). Start from a built-in one with `clamux pipeline init code-change --as my-flow`, then check it with `clamux pipeline check` (it also warns, without failing, about a stage key nothing reads: a `deny:` written on the stage instead of under `permissions:`, a typo like `promt:`).

```yaml
name: my-flow
description: implement, test, review, approve
inputs:                      # what a task of this pipeline asks for (the new-task form follows them)
  goal: { type: text, required: true }
  acceptance: { type: list }
  allowedPaths: { type: list, label: may change }   # files outside these get a ⚑ flag, not a failure
workspace: worktree          # or dir: work in the project folder, no branch, no merge
dir: ~/work/payments-api     # optional: the project this pipeline runs in (absolute or ~; must exist)
account: work                # optional: the account its tasks run under by default (see Accounts)
questions: [question, pergunta]   # outcomes that mean "the agent asks you" (this is the default)
permissions:                 # for every agent stage (Claude Code rules)
  mode: acceptEdits
  allow: ["Bash(npm test *)"]
  deny: ["Bash(git push *)", "Bash(npm publish *)"]
stages:
  - id: implement
    type: agent              # a Claude Code session
    model: sonnet
    prompt: |
      Implement: {{goal}}
      {{#acceptance}}Criteria:
      {{acceptance}}{{/acceptance}}
      If something is unclear, ask: status "question", the questions in the summary.
      {{#feedback}}Fix what this points out, or use these answers: {{feedback}}{{/feedback}}
      Reply JSON: {"status": "done" | "question" | "blocked", "summary": "..."}
  - id: checks
    type: run                # shell commands in the worktree; any failure is "fail"
    run: [npm run typecheck, npm test]
    goto: [{ on: fail, to: implement, max: 2 }]
  - id: review
    type: agent
    model: opus
    readOnly: true           # Edit, Write and NotebookEdit are denied
    outcome: verdict         # the key of the reply's JSON that decides where the task goes
    prompt: |
      Review the changes (git diff {{base}}...HEAD) against: {{goal}}
      Files: {{changes}}
      Reply JSON: {"verdict": "APPROVE" | "CHANGES", "summary": "..."}
    goto: [{ on: CHANGES, to: implement, max: 2 }]
  - id: approve
    type: human              # waits for you: approve, or reject with a note
    goto: [{ on: reject, to: implement, max: 2 }]
```

How a task moves:

- Every agent stage ends its reply with a JSON block (a final bare `{...}` with the outcome key is accepted too); the runner asks again once if it is missing, then the task waits for you with the reason in its log. A session that finished its reply but never reported idle is read from its transcript after a quiet minute. A turn that ends while background agents the agent started are still running is not the end: the runner waits (within the stage's `timeout`) for the agent to pick up again when they report back. An outcome of `done`, `pass`, `ok` or `approve` goes on to the next stage. Anything else follows the stage's `goto` with that outcome, and the reason (failed check output, the reviewer's summary, your note) reaches the next agent as `{{feedback}}`. If that agent's prompt does not use `{{feedback}}` (or a `{{#feedback}}...{{/feedback}}` section), the runner appends it at the end, under `## Feedback from the previous round`, so a note is never lost; `clamux pipeline check` points those stages out.
- Every `goto` needs a `max`. When it is used up, or an outcome has no `goto`, the task stops as `needs-you`: `retry` runs the stage again, `reject` sends it back (your note goes after any feedback its agents had not used yet) or ends it. `retry -m <note>` also gives the stage's agent your note and the reason it stopped, as `{{feedback}}` (after any feedback it had not used yet); at a `run` stage, which has no agent, the note goes to the next agent that runs.
- An outcome listed in `questions:` (default `question` and `pergunta`; a stage's own `questions:` replaces the pipeline's, `[]` turns it off) means the agent asks you something: the task waits as `asking` (`?` in `ls`, `status` and the dashboard), with the reply's summary as its questions (`pipeline show`). `clamux pipeline answer <id> -m "1: a  2: b"` (also `-m -` for stdin, `-F <file>`; `A` in the dashboard) queues it again at the same stage, without counting a `goto`, with the questions and your answer as `{{feedback}}`. The stage's session is kept while it asks (even with `keepSession: false`), so the answer reaches the conversation that asked. A question menu the agent opens on screen (AskUserQuestion) is closed and the agent is told to put its questions in the reply instead; that is not a denial. `check` refuses a `goto` on a question outcome, and a success outcome in `questions:`.
- A `parallel` stage runs its agent stages at the same time, in the same worktree.
- A pipeline with `dir:` is tied to that folder, for a pipeline that only works there (its `.mcp.json`, its `CLAUDE.md`). `clamux pipeline new`/`add` without a folder, and the dashboard's new-task form, put the task in it; a different `--dir` is refused. `clamux pipeline check` fails if the folder does not exist. A pipeline in `~/.clamux/pipelines/` is still found from any folder, unless that project has one of the same name.
- Each task runs under one [account](#accounts): `clamux pipeline new --account <name>` (`-A`), `account:` in a `pipeline add` file, or the account field of the dashboard's new-task form (`←` `→`, it starts at the pipeline's), else the pipeline's `account:`, else the default login (`default`). An account that does not exist (or is not a Claude Code one) is refused with the list of valid ones. The account is saved in the task when it is queued, so changing the pipeline's `account:` later does not move a task in progress. `pipeline ls` and `show` show it.
- Prompts can use the task's inputs and `{{task}}`, `{{branch}}`, `{{base}}`, `{{round}}`, `{{feedback}}`, `{{changes}}` (files changed so far) and `{{previous.<stage>}}` (that stage's summary). `{{#x}}...{{/x}}` is kept only when `x` is set.
- Permission prompts are denied and the agent is told why, up to `maxDenials` (default 3) per stage; then the task stops for you. Folders the pipeline works in are marked as trusted in Claude Code's config, so sessions don't stop on the trust prompt.
- The runner runs two tasks at a time (`--parallel N`), and holds new agent stages while the 5-hour limit is projected over `pauseAt` (default 90%). Stopping it leaves running tasks as they are; the next runner picks them up.
- `clamux pipeline parallel N` (or `start --parallel N` with the runner on) changes that limit without stopping anything: a higher one starts queued tasks at once, a lower one stops no task and only starts new ones once fewer run. `clamux pipeline kick <id>` starts a queued task now, even with every slot taken. `pipeline status` shows the limit in use.
- `clamux pipeline stop` stops only the runner: the stage sessions keep working (nothing is lost, and they keep using the account). The next `start` resumes each agent stage where it was: if its session still works on the prompt, the runner waits for it; if it finished meanwhile, the runner reads its reply. Either way no new round and no second prompt, and the task keeps its slot. A stage starts over (a new round) only when its session is gone. To end the work as well, `clamux pipeline rm <id>` (or `kill` the stage's session).
- Each stage's session is named `<task>-<stage>` and sits in the `pipeline` group, so you can attach to it like any other. Approving or rejecting with `--discard` removes the sessions and the worktree.

Tasks live in `~/.clamux/pipeline/tasks/`, and the runner's log in `~/.clamux/pipeline/events.jsonl` (`clamux pipeline log -f`).

## CLI

<p align="center"><img src="docs/images/cli.png" alt="clamux ls and clamux group ls output" width="760"></p>

| Command | |
|---|---|
| `clamux new <name> [dir] [-g <group>] [-A <account>] [-a claude\|codex\|agy] [-s <session id>] [-d] [--notify\|--no-notify] [-- <agent args>]` | start a session (and attach, unless `-d`) |
| `clamux ls` | every session with its group, agent, state and directory |
| `clamux attach <name>` | connect your terminal to it; `Ctrl-b d` detaches (also with Caps Lock on, and in the keyboard modes Claude Code and Windows Terminal turn on), and the terminal is left as it was. `CLAMUX_DEBUG_KEYS=<file>` logs what the terminal sends, if a key is still missed |
| `clamux send <name> <prompt...> [--force]` | type a prompt into it (refuses if it is busy, unless `--force`) |
| `clamux peek <name>` | print its screen |
| `clamux kill <name>` | stop it; it stays saved and can be resumed |
| `clamux resume <name> [-d]` / `resume --all` | restart a saved session (or all of them), continuing its conversation |
| `clamux clone <name> [new-name] [-g <group>\|--no-group] [-A <account>\|--no-account] [-d]` | start a session with `<name>`'s conversation so far, which then goes its own way (`claude --resume --fork-session` or `codex fork`); it takes the source's folder, arguments, group and account. The source keeps running, untouched. agy sessions cannot be cloned |
| `clamux rename <name> <new-name>` | rename a session; a running one keeps running |
| `clamux forget <name>` | delete a stopped session and its saved record |
| `clamux group ls\|set\|rm\|move` | manage [groups](#groups) |
| `clamux account ls\|add\|login\|rm` | manage agent [accounts](#accounts) |
| `clamux stats [--days N] [-A <account>] [-g <group>] [--json]` | usage limits, cost and where it goes ([more](#usage-limits-and-economy)) |
| `clamux card` | the status card `/clamux:status` shows |
| `clamux handoff <name> [--model <m>] [--yes]` | continue a session in a fresh conversation from a handoff document ([more](#handoff)) |
| `clamux profile ls\|measure [-A <account>]` | MCP servers and plugins a session loads, and their size in tokens |
| `clamux pipeline new\|ls\|show\|diff\|approve\|reject\|retry\|rm\|run\|start\|stop\|pipelines\|check\|init` | run tasks through [pipelines](#pipelines); `clamux pipeline help` lists them all |
| `clamux diagram auto on\|off [<name>]` | ask for a diagram at the end of each turn that edited files |
| `clamux config [skip-permissions on\|off]` | [settings](#settings) for every session |
| `clamux clean` | remove status files of sessions that are gone |
| `clamux notify` | show a test desktop notification (and why it failed, if it did) |
| `clamux setup [--remove]` | register the [MCP server](#mcp-server), its skill and the Claude Code plugin with the installed CLIs |
| `clamux mcp` | run the MCP server on stdio |

## SDK

The package exports a typed client for driving sessions from your own code. Sessions are the same ones the dashboard shows, so a script can talk to a session you have open, and you watch it happen.

```ts
import { Clamux, ClamuxError } from "@renatex314/clamux";

const cx = new Clamux();
await cx.create("refactor", { dir: "~/projects/app" }); // detached; notify defaults to false here
await cx.waitForIdle("refactor");                       // wait for Claude to start up

const { answer } = await cx.ask("refactor", "Rename foo to bar", { timeoutMs: 120_000 });
console.log(answer);                                    // Claude's final reply, as plain text

for await (const change of cx.watch()) {                // every state change, until you abort
  console.log(change.name, change.from, "->", change.to);
}
```

<details>
<summary><b>API reference</b></summary>

| Method | |
|---|---|
| `list()` / `get(name)` | session snapshots: `name`, `state`, `detail` (current tool), `ageS`, `cwd`, `group`, `account`, `live`, `sessionId`, `transcriptPath`, `resumable` |
| `create(name, { dir, agent, sessionId, group, account, notify, claudeArgs })` | start a session (async); `sessionId` continues an existing conversation; `group` fills in what is left out from the group's defaults; `account` runs it under a matching named login |
| `groups()` / `setGroup(name, { dir, notify, agent, args, account })` / `removeGroup(name)` / `moveToGroup(name, group \| null)` | manage groups (`null` clears a default) |
| `accounts()` / `addAccount(name, { agent, dir, share })` / `removeAccount(name)` | manage agent accounts; each new one logs in once with `clamux account login` |
| `send(name, prompt, { force })` | type a prompt; throws `BUSY` if the session is working/waiting |
| `ask(name, prompt, opts)` | `send` then wait until Claude finishes that turn (working -> idle); returns `{ session, answer, screen, transcriptPath }`, where `answer` is Claude's final reply as plain text |
| `lastAnswer(name)` | Claude's most recent reply in the session (read from its transcript), or `null` |
| `markRead(name)` | clear the session's `unread` flag (`ask` does it for you once it has the reply) |
| `waitFor(name, predicate, { timeoutMs, pollMs, signal })` / `waitForIdle` | wait for a condition |
| `press(name, ...keys)` | key names (`Enter`, `Down`, `Escape`, `C-c`, ...) or literal text, e.g. `press("x", "y")` to answer a permission prompt |
| `screen(name)` | the exact screen right now (async) |
| `peek(name)` | the screen from a file refreshed ~8x/second (sync, may trail slightly) |
| `watch({ pollMs, signal })` | async iterator of `{ name, from, to, session }` |
| `kill(name)` | stop a session; it stays saved (`resumable: true`) |
| `resume(name)` | restart a saved session and continue its conversation; returns `{ session, resumed }` |
| `clone(name, to?, { group, account })` | fork the session's conversation into a new session (`to` defaults to `<name>-clone`); resolves to `{ session, forked }`, where `forked` is false if there was no conversation yet |
| `rename(name, to)` | rename a session, running or not (`EXISTS` if the name is taken) |
| `forget(name)` | delete a stopped session and its saved record (`BUSY` if it is running) |
| `attach` / `clean` | as in the CLI (`attach` is async) |

Errors are `ClamuxError` with a `code`: `INVALID`, `EXISTS`, `NOT_FOUND`, `BUSY`, `TIMEOUT`, `ABORTED`, `HOST_FAILED`.

- `answer` is the text of Claude's final reply, read from the session transcript (tool calls and earlier commentary in the same turn are left out). It is `null` if the transcript could not be read; `screen` is the whole interface as a fallback. For the full conversation, read the JSONL at `transcriptPath`.
- If Claude stops to ask permission the session sits in `waiting`, so `ask()` will time out. Use `watch()` to notice it and `press()` to answer, or set `timeoutMs`.
- Sessions you create stay alive after your script exits; `kill` them when done.
- The SDK and the dashboard share the same sessions as long as they run as the same user (same home directory, and the same `CLAMUX_HOME` if you set one).

</details>

## MCP server

`clamux mcp` runs clamux as an [MCP](https://modelcontextprotocol.io) server on stdio, so Claude Code (or any MCP client) can create and drive sessions itself: "split this refactor across three sessions and report back".

```bash
npm install -g @renatex314/clamux
clamux setup
```

`clamux setup` registers the server for all your projects (`claude mcp add --scope user`), installs the clamux plugin (`/clamux:status`, `/clamux:stats`, `/clamux:diagram`, `/clamux:handoff`, from a local marketplace under `~/.clamux/plugin`) and a skill at `~/.claude/skills/clamux/` that tells Claude when and how to use the tools: the create/ask/kill workflow, parallel and long tasks, what each state means, and to show you permission and folder-trust prompts rather than approving them blindly. Restart Claude Code (or run `/mcp`) afterwards. `clamux setup --remove` undoes both. It is safe to run again after upgrading; it replaces the earlier registration and skill. When `codex` or `agy` is on your PATH, setup configures those CLIs too.

The registered command is `clamux mcp` when `clamux` is on your PATH, otherwise the absolute path of the install that ran `setup`. It only touches the user-scope MCP registration, the `clamux` plugin and marketplace, and `~/.claude/skills/clamux/`; your `settings.json` is not modified otherwise. The plugin can also be installed straight from GitHub: `claude plugin marketplace add renatex314/clamux && claude plugin install clamux@clamux` (its commands then run `clamux` from your PATH).

<details>
<summary><b>Other clients and manual setup</b></summary>

```bash
claude mcp add clamux -- npx -y @renatex314/clamux@latest mcp
```

Use `@latest` as shown: when the current directory is this very project, a bare `npx @renatex314/clamux` runs the local checkout instead of downloading the package, and fails if it is not linked.

Other clients: `{ "mcpServers": { "clamux": { "command": "npx", "args": ["-y", "@renatex314/clamux@latest", "mcp"] } } }`.

</details>

| Tool | |
|---|---|
| `list_sessions` | all sessions with state (`working`, `idle`, `waiting`, ...), group, and whether they are `resumable` |
| `list_groups` | groups with their defaults and sessions |
| `list_accounts` | available named logins and their sessions |
| `create_session` | start a session in a directory (`name`, `dir`, `agent`, `session_id`, `group`, `account`, `claude_args`, `notify`) |
| `ask` | send a prompt, wait for Claude to finish, return its final reply as text |
| `send_prompt` / `wait_for_session` / `get_answer` | the same in separate steps: send and return, wait until it stops working, read the latest reply |
| `read_screen` / `press_keys` | see the terminal and send keystrokes, e.g. to answer a permission prompt |
| `kill_session` / `resume_session` / `forget_session` | stop (stays saved), continue the conversation later, delete for good |
| `rename_session` | give a session a new name; a running one keeps running |
| `usage_summary` | usage limits with their projection, cost by day, project, model and tool, and where the limit goes |
| `handoff_session` | continue a session in a fresh conversation from a handoff document it writes (`model` to switch) |
| `clone_session` | start a copy of a session (yourself included) with its conversation so far, to split work or try something without touching the original |

Long waits don't fail: if a session is still working at the timeout, or stops on a permission prompt or the first-time folder-trust prompt, the tool returns its state and screen with a hint, and the caller continues with `wait_for_session` or `press_keys`. Errors are tool errors prefixed with the code (`NOT_FOUND`, `BUSY`, ...). Sessions keep running after the MCP server exits.

While a session's agent waits in `ask` or `wait_for_session` on another session, the dashboard shows it as `working (waiting on <name>)` instead of idle, all the way down a chain of delegations; a `waiting` prompt in the caller still shows as `waiting`. The record is dropped when the call returns, and ignored if the caller's process is gone, the other session stopped, or the call's timeout passed. The same goes for the SDK's `ask` and `waitFor` run from inside a session (for example a script the agent runs).

> [!WARNING]
> Whoever can call these tools can make Claude Code run prompts (and so tools) in any directory you can reach. Add the server only to clients you trust.

## Saved sessions

Every session is saved when you create it: `~/.clamux/saved/<name>.json` records its directory, the agent arguments, whether it notifies, and the id of the conversation it holds (kept current by the hooks, so it follows `/clear`). Killing a session, rebooting, or a crash only stops the process. The record stays, and the session shows in the list as `ended` or `dead` with `resumable`. `clamux resume <name>` (or `r` in the dashboard) starts it again with `claude --resume <id>`, so the conversation continues where it left off. `clamux resume --all` restarts everything that is not running, e.g. after a reboot.

A conversation you started outside clamux can be brought in too: `clamux new <name> -s <session uuid>` (or `u` in the dashboard, or `sessionId` / `session_id` in the SDK and MCP server) starts a session with `claude --resume <uuid>` in the directory that conversation ran in, found from its transcript under `~/.claude/projects`. With `-a agy` it takes an agy conversation id and uses `agy --conversation <id>`.

If the session never had a conversation (nothing was sent before it stopped), there is nothing to resume, so it starts fresh with the same directory and arguments. `forget` (`d` in the dashboard) deletes the record; a name that is still saved cannot be reused by `new` until then.

## Notifications

A desktop notification fires when a session goes from working to idle, or needs your permission (macOS: Notification Center with a sound; Windows: toast; Linux: `notify-send`). Pass `--no-notify` to `new`, or set it on a group, to turn it off. Sessions started from the SDK or the MCP server only notify when created with `notify: true` (or in a group that notifies). `clamux notify` shows a test notification and prints why it failed, if it did; errors from sessions' notifications go to `~/.clamux/notify.log`.

## Settings

`clamux config skip-permissions on` skips tool approval prompts for all three agents on the next start or resume. Sessions already running keep their settings.

- Claude Code and Antigravity CLI receive `--dangerously-skip-permissions`. Claude may ask you to confirm once.
- Codex receives [`--ask-for-approval never`](https://developers.openai.com/codex/cli/reference/). Its sandbox and hook trust settings stay in effect. Commands the sandbox blocks can fail without a prompt. Explicit Codex approval flags passed to the session or group take precedence.

`clamux config skip-permissions off` (the default) stops clamux from adding these flags. This also applies to Antigravity, which earlier releases always started with permission prompts disabled. Explicit session and group arguments still apply. Run `clamux config` to see the current setting in `~/.clamux/config.json`.

Everything clamux keeps lives in `~/.clamux`. Set `CLAMUX_HOME` to use another directory, for a separate set of sessions (for example for tests or demos).

## How it works

Status comes from lifecycle hooks. For Claude Code, they are loaded per session with `claude --settings ~/.clamux/settings.json` (`~/.claude/settings.json` is never touched), which also sets the status line; a session whose group disables plugins gets a file of its own under `~/.clamux/run/settings/`. For Antigravity CLI (`agy`), they are registered under the `"clamux"` key in `~/.gemini/config/hooks.json` and only report status for sessions started through clamux (`CLAMUX_NAME` in the environment).

Each session is a small detached host process (`clamux host <name>`) that owns the agent through a pseudo-terminal and keeps a virtual screen of what it draws. The host listens on a unix socket (a named pipe on Windows). `attach` connects your terminal to it (replaying the current screen first), `send` and `press` write input to it, and the host also keeps a plain-text copy of the screen in `~/.clamux/run/` so the dashboard preview and `peek` are cheap. Sessions keep running when you close the dashboard or your terminal.

A prompt from `send` (or `s`, `ask`, `send_prompt`) goes in as a bracketed paste, the way a terminal pastes text, so its newlines and characters like `#`, `!` or `/` are text rather than keystrokes. Enter is pressed once the agent has drawn it, and if it never shows up nothing is submitted and `send` fails.

On Windows the host uses the ConPTY that ships with node-pty (the one Windows Terminal uses) instead of the older one built into Windows, which leaves stray characters behind when Claude Code scrolls; set `CLAMUX_CONPTY_DLL=0` to go back to the built-in one.

### States

| State | |
|---|---|
| `working` | busy, with the current tool, or waiting on another session (`waiting on <name>`) through `ask` / `wait_for_session` |
| `idle` | done, waiting for the next prompt |
| `unread` | idle, with a reply nobody has looked at yet. Attaching, selecting it in the dashboard, or getting the reply through `ask` / `get_answer` marks it read. The SDK and MCP report it as `idle` with `unread: true`, and piped `clamux ls` output as `idle` |
| `waiting` | needs permission or an answer from you |
| `starting` | not ready yet, e.g. sitting on the folder-trust prompt |
| `stale?` | working, but no event for 15 minutes |
| `dead` | the session host vanished |
| `ended` | stopped; `resumable` if it can be brought back |

## Development

```bash
npm install
npm run build
ln -s "$PWD/dist/cli.js" ~/.local/bin/clamux   # optional (macOS/Linux): run `clamux` from anywhere
```

On Windows, run `npm link` instead (or call `node dist\cli.js`). `node-pty` provides the pseudo-terminal. It ships prebuilt binaries for macOS and Windows; on Linux it compiles on install, so you need a C++ toolchain (`build-essential` or equivalent).

`npm run typecheck` checks types; `npm run build` bundles to `dist/` and emits type declarations; `npm test` builds and runs the tests. They use a fake `claude`, an isolated `HOME` and real pseudo-terminals, so they never touch your real sessions or your subscription.

<details>
<summary><b>Source layout</b></summary>

- `src/hook.ts`: the hook Claude Code calls on each event; writes `~/.clamux/status/<name>.json`
- `src/status.ts`: reads status files and derives the displayed state
- `src/delegation.ts`: records which session is waiting on which (`ask` / `waitFor` from inside a session), so the caller shows as working
- `src/host.ts`: the per-session host: pty, virtual screen, socket server
- `src/sessions.ts`, `src/registry.ts`, `src/attach.ts`: create / resume / send / kill / attach, and discovering live sessions
- `src/saved.ts`, `src/groups.ts`, `src/accounts.ts`, `src/config.ts`: the per-session records that make resuming possible, groups, accounts, and settings
- `src/ipc.ts`, `src/keys.ts`, `src/notify.ts`, `src/env.ts`: protocol framing, key names, desktop notifications, environment hygiene
- `src/tui.tsx`, `src/dirpicker.tsx`: the Ink dashboard (loaded lazily so hooks start fast) and its folder picker
- `src/cli.ts`: entry point and subcommands
- `src/client.ts`, `src/index.ts`, `src/errors.ts`, `src/transcript.ts`: the SDK
- `src/usage/`: usage metrics: `scan.ts` (incremental index of the transcripts), `pricing.ts`, `limits.ts` (limit snapshots and projection), `report.ts`, `statusline.ts`, `profile.ts` (MCP servers and plugins), `views.ts`/`lines.tsx` (dashboard tabs), `commands.ts`; `src/handoff.ts`, `src/policy.ts`: handoffs; `src/plugin.ts`: the Claude Code plugin `setup` installs
- `src/mcp.ts`: the MCP server (`clamux mcp`); `src/setup.ts`, `src/skill.ts`: `clamux setup` and the skill it installs

</details>

## License

[MIT](LICENSE)
