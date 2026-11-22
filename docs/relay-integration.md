# Relay integration map (clamux-mobile)

Status: reconnaissance for M0, nothing implemented. Code references are to v0.10.0 (`7e8f4b4`). The design it
plugs into is ADR 0001 of clamux-mobile ("relay with end-to-end encryption"): `clamux login` (Google), a per-machine
**link** process, an X25519 instance key, `clamux pair` (QR), online leases, an RTDB "doorbell", and encrypted FCM
pushes. This document says *where* each piece goes in this codebase and what can break.

> **Superseded in part by clamux-mobile ADR 0002 (2026-11-21).** Where this map differs, the ADR wins:
> no Firebase SDK (Identity Toolkit + Secure Token + RTDB REST streaming only; presence = the relay lease, no
> `onDisconnect`); all commands under `clamux remote login|logout|pair|devices|instances|subscribe|link|enable|disable`
> (autostart = `remote enable --autostart`); Noise is implemented on `@noble/*` keeping IKpsk2; remote `create` takes
> only `name|group|dir|agent` (no `account`); `press` allowlist = Enter, Escape, Tab, Up, Down, Left, Right, BSpace,
> Space, C-c, y, n, 1–9; push ignores the session `notify` flag; `remote pair` **refuses** inside a clamux session;
> `engines` is `>=20.19`.

**Ground rule: the whole feature is opt-in.** Without `clamux login`, no link process starts, nothing touches the
network, no new dependency is loaded, and every existing command behaves exactly as today (see "Compatibility").

---

## 1. How processes are started today (the model for the link)

| What | Where |
|---|---|
| Session host spawned detached: `spawn(process.execPath, [selfPath(), "host", name], { detached: true, stdio: "ignore", windowsHide: true })`, then `unref()` | `src/sessions.ts:474-485` |
| Host env: `childEnv()` + `CLAMUX_NAME`, a random `CLAMUX_ID`, `CLAMUX_NOTIFY` | `src/sessions.ts:480`, `src/env.ts:15` |
| Caller waits up to 10 s for the registry file to appear, else reads `<name>.err` | `src/sessions.ts:487-503` |
| Internal subcommand dispatched *before* help/the main switch, lazily importing the module | `src/cli.ts:217-221` |
| Host failure written where the caller finds it | `src/host.ts:348-356` |
| Host listens on a unix socket / named pipe, `chmod 0600` on unix | `src/host.ts:301-307`, `src/paths.ts:26-32` |
| Registry `{pid, endpoint, cwd, startedAt}` written atomically, liveness by `process.kill(pid, 0)` | `src/registry.ts:19-33` |
| Clean shutdown on SIGTERM/SIGINT/SIGHUP | `src/host.ts:309-327` |
| `selfPath()` = this package's own `dist/cli.js` (never `argv[1]`) | `src/paths.ts:39-41` |

There is **no daemon manager** today: hosts are started on demand and do not survive a reboot (they come back with
`clamux resume`). Nothing is installed in launchd/systemd/Task Scheduler.

## 2. Where the link lives

### 2.1 Process

A new internal subcommand `clamux link run` (hidden, like `host`) runs `src/link/main.ts`. It is spawned exactly
like a host (`sessions.ts:474`): `process.execPath` + `selfPath()`, `detached`, `stdio: "ignore"`, `windowsHide`,
`unref()`. Differences:

- **Environment**: `childEnv()` does *not* strip clamux's own session variables (`src/env.ts:2-13`). The link must
  be spawned **without `CLAMUX_NAME`, `CLAMUX_ID`, `CLAMUX_NOTIFY`**. Otherwise, if `clamux login` was run from
  inside a session (an agent typing it), every remote `create` would inherit that session's account
  (`callerAccount`, `src/sessions.ts:373-377`) and every wait would be recorded as that session delegating
  (`delegating`, `src/delegation.ts:31-33`).
- **cwd**: `HOME_DIR` (or `os.homedir()`), not a project directory.
- **Errors/logs**: `stdio: "ignore"` like the host; the link writes `LINK_DIR/link.log` (rotated, size-capped,
  **no message bodies, tokens or keys**) and `LINK_DIR/link.err` for startup failures, mirroring `host.ts:352`.

### 2.2 Who starts it

1. `clamux login` starts it after a successful login; `clamux logout` stops it.
2. `ensureLink()` (cheap: read the lock, `pidAlive`) is called by long-lived entry points: the TUI
   (`src/tui.tsx:568`), `createSession`/`resumeSession` (`src/sessions.ts:127`, `:283`) and `clamux link start`.
   It **must not** run in `clamux hook` (`src/cli.ts:216`, called on every agent event) or `clamux host`.
   It only acts when `LINK_DIR/instance.json` exists, i.e. after a login.
3. Surviving reboots (opt-in, later): `clamux link install` / `uninstall` writes a launchd LaunchAgent
   (`~/Library/LaunchAgents/…plist`, `KeepAlive`), a systemd `--user` unit (`~/.config/systemd/user/…service`), or a
   Windows Task Scheduler "at logon" task (`schtasks /create /sc onlogon`). Each runs `node <selfPath> link run`
   with the same `CLAMUX_HOME`. Without it, the link is online whenever clamux was used since boot. This is a
   product decision (the ADR wants 24/7 listening).

### 2.3 One link per machine / per `CLAMUX_HOME`

"Per machine" in practice means **per `CLAMUX_HOME`**: a second `CLAMUX_HOME` is a separate instance with its own
key (that is exactly what the tests need).

Lock = **the link's control endpoint**. Binding a socket/pipe is atomic and is released by the OS when the process
dies, so it works on all three platforms without lock files going stale:

- Endpoint: `LINK_DIR/link.sock` on unix (with the same `/tmp/clamux-link-<hash>.sock` fallback as `endpointFor`,
  `src/paths.ts:29-31`), `\\.\pipe\clamux-link-<hash>` on Windows (`<hash>` = sha1(`HOME_DIR`), `paths.ts:27`).
  The distinct `clamux-link-` prefix avoids any clash with a session endpoint.
- Start-up: try `listen`. On `EADDRINUSE` (unix: the socket file exists), **connect first**: if a link answers
  `ping`, exit 0 (already running); only if the connect fails is the file stale, and then remove it and retry.
  Do **not** copy `host.ts:302`, which removes the socket unconditionally; that is fine for a host (unique id) but
  would let a second link steal a live one's endpoint.
- `LINK_DIR/link.pid` (`{pid, runId, version, startedAt}`, atomic write) is informational, for `clamux link status`.
- The control endpoint speaks the same newline-JSON framing (`src/ipc.ts`): `ping` → `{version, runId, online,
  lease, devices}`, `stop`, `pair-begin`/`pair-confirm` (used by `clamux pair`), `reload` (devices changed).
- **Upgrades**: the installed package path changes contents on `npm i -g`, but a running link keeps the old code.
  `ensureLink()` compares `ping.version` with its own `package.json` version (read as in `src/mcp.ts:47`) and
  restarts an older link (`stop`, then spawn).

The relay enforces "one online lease per instance" (`run_id`); the local lock only avoids wasting a takeover.

### 2.4 Where the link's files go: never in `RUN_DIR`, `STATUS_DIR` or `SAVED_DIR`

`liveSessions()` treats **every `*.json` in `RUN_DIR` as a session registry** and deletes run files for dead pids
(`src/registry.ts:43-60`); `statusNames()`/`savedNames()` do the same for `status/` and `saved/`
(`src/status.ts:83`, `src/saved.ts`). Anything the link writes there would show up in `clamux ls`, or be deleted.
Everything goes under a new `LINK_DIR`.

## 3. Credentials: `$CLAMUX_HOME/link/`

Add to `src/paths.ts` (next to `SAVED_DIR`, line 12):

```ts
/** clamux-mobile link: instance key, relay tokens, paired devices. Only exists after `clamux login`. */
export const LINK_DIR = path.join(HOME_DIR, "link");
```

| File | Content | Mode |
|---|---|---|
| `instance.key` | X25519 private key (raw 32 bytes or PKCS#8) | 0600 |
| `instance.json` | `instance_id`, public key, relay URL, label | 0600 |
| `tokens.json` | relay refresh token (rotating), current access JWT + exp, account email | 0600 |
| `firebase.json` | Firebase refresh token / persisted auth state | 0600 |
| `devices.json` | pinned device static public keys, names, last `seq` per device for pushes | 0600 |
| `link.sock`, `link.pid`, `link.log`, `link.err` | runtime | 0600 |

Today **nothing sets file modes** except the host socket (`src/host.ts:307`); `HOME_DIR` is created with the
default umask (`src/sessions.ts:64`, `src/config.ts:24`) and files are written with default permissions. New
helpers, e.g. `src/link/secure-fs.ts`:

- `mkdirSync(LINK_DIR, { recursive: true, mode: 0o700 })` plus an explicit `chmodSync(LINK_DIR, 0o700)` (the mode
  is ignored if the directory exists and is filtered by umask).
- `writeSecret(file, data)`: `writeFileSync(tmp, data, { mode: 0o600, flag: "wx" })`, then `renameSync` (the
  existing atomic-write pattern, `src/status.ts:68-70`, plus a mode; the temp name must not end in `.json`).
- On read, refuse (or fix and warn) if the file is group/world-readable (`stat.mode & 0o077`), like ssh does.
- **Windows**: POSIX modes are ignored. Whenever `clamux remote` uses `LINK_DIR` (new or already there; once per
  process) it runs `%SystemRoot%\System32\icacls.exe <dir> /inheritance:r /grant:r *<SID>:(OI)(CI)F`: inherited
  entries removed, full control only for the current user's SID (from `%SystemRoot%\System32\whoami.exe /user`;
  falls back to `%USERDOMAIN%\%USERNAME%`), inherited by what is created inside. If it fails the command stops
  (`src/remote/windows.ts`, `src/remote/secure-fs.ts`). System tools are always run by absolute path: Windows may
  look in the current directory first, where a cloned repository could plant an `icacls.exe`. This path is guarded by platform and not run by the test suite (macOS/Linux only so
  far). Files are still not encrypted at rest: DPAPI or the credential manager is a follow-up, like
  Keychain/libsecret on the other systems.
- Tests: everything sits under the temp `HOME` (`test/sdk.test.mjs:11-29`), so no credential can reach the real
  `~/.clamux`. Add a test that `LINK_DIR` files are 0600/0700 (skip on win32).

Never log or print the private key, tokens, or the pairing `psk`.

**Implemented in m1-cli-login** (`src/remote/secure-fs.ts`): directory 0700 (owner checked), files 0600 written
atomically; reads refuse symlinks (`O_NOFOLLOW`), non-regular files, files of another owner and files others can
read; `remote.json` that others can change is refused. Accepted risks, reviewed in the m1-cli-login security
review:
- A refresh whose answer is lost twice (the retry too) leaves the old token on disk; presented again after the
  relay's 20 s grace window it counts as reuse, the relay revokes the session and the user logs in again.
- Taking over an abandoned `refresh.lock` (only after a crash) is a rename-then-check; if a third process creates
  a new lock in the microseconds between, two processes can believe they hold it. The relay's refresh rotation
  stays consistent (at most one live token per family); the loser sees `SESSION_ENDED`.
- Windows: protection is the directory ACL above; no POSIX mode checks on read.
- Opening the browser passes the authorization URL (with `state`, the PKCE challenge and the `nonce`, none of which
  is a credential) on the `open`/`xdg-open`/`rundll32` command line, visible to other local users in the process
  list for a moment. Without the code (which only reaches our 127.0.0.1 listener) and the verifier (never leaves
  the process) they cannot complete the login.

## 4. How the link reads states and runs operations

The link runs in-process with the SDK (`new Clamux()`, `src/client.ts:121`), the way the MCP server does
(`src/mcp.ts:8`). No new IPC with session hosts is needed for the first version.

### 4.1 States

- `cx.list()` (`client.ts:123`) = `snapshot(liveSessions())` (`status.ts:132`): reads `status/*.json`,
  `run/*.json` and `saved/*.json` every call. Cheap for tens of sessions. Note it has a side effect: it removes run
  files of dead hosts (`registry.ts:57`), which is fine.
- `cx.watch()` (`client.ts:249-261`) polls `list()` every 500 ms and yields when a session's **`state`** changes.
  It does **not** fire on `unread`, `detail`/tool, `group` or rename-only changes, and it has no initial event
  for existing sessions. For the app's live list, the link should diff whole `Row`s (or the fields the app
  shows) itself, over the same poll, and send `{type: "sessions", rows}` / deltas on `subscribe`.
- **Push triggers** (`working→idle`, `→waiting`): same rule as the desktop notification in the host
  (`src/host.ts:330-340`). Open question for product: honour the per-session `notify` flag (`saved.ts` `notify`)
  for pushes too, or not. The link runs one watcher for all sessions, independent of the relay connection.
- `rename` shows up in `watch()` as a new name appearing; the old one disappears without an event.

### 4.2 Operations (RPC `{id, op, args}` from the app → SDK)

| op | SDK call | Notes / allow-list rule |
|---|---|---|
| `list` | `cx.list()` | strip `cwd`/`transcriptPath`? They are only sent E2E, but keep the payload minimal |
| `groups` | `cx.groups()` (`client.ts:315`) | |
| `screen` | `cx.screen(name)` (`client.ts:159`) | asks the host (`sessions.ts:516`); `cx.peek` is the cheaper file read |
| `lastAnswer` | `cx.lastAnswer(name)` (`client.ts:243`) | |
| `send` | `cx.send(name, prompt, {force})` (`client.ts:145`) | throws `BUSY` on working/waiting; `force` only when the user explicitly chose it; cap prompt size |
| `press` | `cx.press(name, ...keys)` (`client.ts:154`) | `keyToBytes` types **any unknown string literally** (`src/keys.ts:9-15`): allow-list key names (`Enter`, `Escape`, arrows, `Tab`, `y`/`n`, digits, `C-c`) and cap the count |
| `markRead` | `cx.markRead(name)` (`client.ts:234`) | |
| `create` | `cx.create(name, {dir, group, account, agent})` (`client.ts:132`) | **never** forward `claudeArgs`/`args` or `sessionId` from the phone: `--settings <file>` or `--dangerously-skip-permissions` would turn a compromised phone into arbitrary command execution. `dir` must exist and be a directory (already checked, `sessions.ts:171`); consider limiting it to group dirs / recent dirs |
| `kill` | `cx.kill(name)` (`client.ts:269`) | state-changing: never auto-retried after reconnect (ADR) |
| `resume` | `cx.resume(name)` (`client.ts:277`) | |
| `rename` | `cx.rename(name, to)` (`client.ts:299`) | |
| `subscribe` | link-side poller (4.1) + screen polling | see "live screen" below |

Not exposed: `attach`, `forget`, `clean`, `setGroup`/`removeGroup`, accounts, `clone`, config. Errors map
`ClamuxError.code` (`src/errors.ts`) to `{ok: false, error: {code, message}}` like `mcp.ts:16-23` does.

**Live screen**: do **not** use the host's `attach` message for remote viewers. `attach` resizes the real pty to the
client's size (`host.ts:252-257`) and then streams raw output; a phone would reflow the session for everyone. For
v1, poll `cx.screen()` (or `capturePane`, `sessions.ts:507`, refreshed every ~120 ms by the host, `host.ts:57`)
while subscribed, and send only when it changed. A later host message such as `watch-screen` (no resize) needs a
capability flag in the host's `pong` (`host.ts:273`) so the link still works with hosts started by an older version.

**Revocation and open channels (m1-cli-link):** the link re-reads `devices.json` on every `peer up`, so a device
removed from it (local revocation) gets no new channel; a channel that is already open stays open until that device's
next `peer up` (or the link restarts). Closing it at once is the job of `clamux remote devices revoke` (it must also
tell the running link, through its control socket). The link cannot close a device's connection at the relay
(protocol v1 §5); it drops the channel and ignores that device's frames.

Authorization is the E2E channel: an op is accepted only on a Noise_KK channel whose remote static key is pinned in
`devices.json`. The relay's JWT only routes.

## 5. New CLI commands and where they fit in `src/cli.ts`

`main()` dispatches with one `switch` (`src/cli.ts:224-387`); help text is the `HELP` constant (`src/cli.ts:17-51`);
heavy modules are imported lazily inside the `case` (pattern: `setup`, `src/cli.ts:225-232`). New cases, each
importing from `src/link/*` only when run:

| Command | What | Notes |
|---|---|---|
| `clamux login [--no-browser]` | OAuth for installed apps with PKCE + loopback `127.0.0.1` (device flow with `--no-browser`), `POST /v1/auth/google` with the instance pubkey, writes `LINK_DIR`, starts the link | creates the instance key on first login; prints "remote access on" |
| `clamux logout [--all]` | revoke tokens at the relay, stop the link, delete `tokens.json`/`firebase.json` (keep the instance key unless `--forget-instance`) | |
| `clamux pair [--rotate-key]` | asks the link for a pairing window, renders the QR, waits, then asks `Pair "<device>" (key ab12…)? [y/N]` | needs a TTY (`if (!process.stdin.isTTY) die(...)`, as `src/cli.ts:189`) |
| `clamux devices [ls] \| revoke <id>` | list/revoke paired phones | revocation is local first (authoritative), then the relay |
| `clamux instances [ls] \| release <name> \| use <name> \| revoke <name>` | the account's instances and leases | |
| `clamux subscribe [--manage]` | open Stripe Checkout / Customer Portal in the browser, poll "processing…" | |
| `clamux link [status] \| start \| stop \| install \| uninstall \| --takeover` | manage the link process | `link run` is internal, dispatched next to `host` (`src/cli.ts:217`) |

**Naming clash to decide** (cto): `clamux account login <name>` already exists and means *Claude Code* accounts
(`src/cli.ts:156-207`, `src/accounts.ts`). A top-level `clamux login` (Google, for the relay) next to it is
confusing. Options: keep the ADR names but group them under a "Remote access (clamux-mobile)" block in `HELP`; or
namespace everything as `clamux remote login|pair|devices|instances|subscribe|link`. Recommendation: the
namespace (one help block, no clash, `clamux remote` alone prints the status).

MCP (`src/mcp.ts`) and the SDK exports (`src/index.ts`) stay unchanged at first: agents should not be able to
pair devices or log in.

## 6. New dependencies (measured on the npm registry, 2026-11-21)

Current runtime deps: `@modelcontextprotocol/sdk`, `@xterm/*`, `ink`, `ink-text-input`, `node-pty` (native),
`react`, `zod` (`package.json`).

| Need | Candidate | Version / license / unpacked size | Notes |
|---|---|---|---|
| Noise | `noise-handshake` (Holepunch) | 4.2.1, Apache-2.0, 29 KB + `sodium-universal` → `sodium-native` (MIT, **19 MB, native addon** with prebuilds) | supports IK/XX/…, but **only `psk0`** ("other psk positions are not currently supported"): it **cannot do `IKpsk2`** from the ADR |
| | `noise-protocol` (emilbayes) | 3.0.2, ISC, 51 KB + sodium | **no PSK patterns at all** ("PSK … may be added later"); last release 2023 |
| | Noise state machine over `node:crypto` | 0 deps | Node has X25519 (`crypto.diffieHellman`), `chacha20-poly1305` and `blake2s256`/`sha256` built in (checked on this machine). The handshake state machine is ~300 lines, validated against the public Noise test vectors (cacophony/snow), which the Kotlin side has to pass too |
| | `@noble/ciphers` + `@noble/curves` + `@noble/hashes` | 2.4.0, MIT, 0.5 + 1.5 + 0.7 MB, pure JS, audited | same state-machine work as `node:crypto`, but the primitives match byte for byte what can be used elsewhere |
| WebSocket to the relay | `ws` | 8.23.0, MIT, 150 KB, 0 deps | the global `WebSocket` is only stable from Node 22; `engines` says `>=20` |
| Firebase RTDB + Auth | `@firebase/app` + `@firebase/auth` + `@firebase/database` | 0.16.7 / 1.13.11 / 1.1.6, Apache-2.0, ~0.4 + 15 + 8 MB (+ `faye-websocket`) | the `firebase` umbrella package is 39 MB (all products): depend on the three scoped packages. In Node, auth persistence is in memory by default: a small custom persistence storing the refresh token in `LINK_DIR/firebase.json` (0600) is needed. `onDisconnect()` (presence) needs the SDK's realtime protocol; the REST/SSE API alone cannot do it |
| QR in the terminal | `uqr` | 0.1.3, MIT, 77 KB, 0 deps | renders to unicode/ANSI; recommended |
| | `qrcode` | 1.5.4, MIT, 132 KB + `pngjs`, `yargs`, `dijkstrajs` | heavier |
| | `qrcode-terminal` | 0.12.0, Apache-2.0 (in the repo; no `license` field on npm), 94 KB | unmaintained since 2022 |
| Google OAuth | none | | PKCE + loopback with `node:http`, `node:crypto` and `fetch`; the relay verifies the ID token. The desktop OAuth client id ships in the package; Google treats an installed-app "secret" as public, but it still is not committed to git if avoidable |

**Decision needed (cto / security review):** no maintained JS Noise library found supports `IKpsk2`. Options:
(a) implement Noise over `node:crypto` or `@noble/*` primitives with the official vectors (recommended: no native
addon, no 19 MB `sodium-native`); (b) switch pairing to `IKpsk0` with `noise-handshake` (changes the ADR; psk0
mixes the psk before the first DH, and still binds the QR secret); (c) contribute psk2 upstream. Either way, the
Kotlin implementation must pass the same vectors.

All new deps are loaded with `await import()` from `src/link/*` only, so `clamux hook`, `host`, the TUI and the SDK
do not pay for them at startup; but they **are** installed for every user (`npm i -g` size grows by ~25 MB with
Firebase). Optional dependencies would keep the base install small but complicate support: decide before M1.

## 7. Compatibility risks

1. **Opt-in must be literal.** No `LINK_DIR/instance.json` → `ensureLink()` returns immediately, no process,
   no network, no new imports. Test: run the whole existing suite unchanged (it never logs in) and assert no
   `link/` dir is created.
2. **Hook latency.** `clamux hook` runs on every agent event (`src/cli.ts:216`, `src/hook.ts:23`). Nothing in it
   may import `src/link/*` or check the link.
3. **Session env leaking into the link** (2.1): strip `CLAMUX_NAME`/`CLAMUX_ID`/`CLAMUX_NOTIFY`.
4. **Files in `RUN_DIR`/`status/`/`saved/`** would become phantom sessions (2.4).
5. **Remote `attach`** would resize sessions under the user (4.2).
6. **Remote command injection** via `create` args, `sessionId` or literal `press` text (4.2). Note that `send`
   itself is "run anything Claude will run", especially with `skip-permissions` on (`src/config.ts:7`,
   `src/sessions.ts:466-467`): that is the product, so the E2E authentication is the real fence.
7. **Pairing secret on screen files.** If `clamux pair` runs *inside* a clamux session, the host saves the screen
   as text to `run/<name>.screen` (`src/host.ts:139-154`) and MCP `read_screen` exposes it to agents: the QR (and
   so the `psk`) would be readable for its 5 minutes. Mitigations: never print the psk as text, warn or refuse when
   `selfName()` is set (`src/identity.ts:9`), and the relay's same-Google-account check plus the local
   confirmation still apply.
8. **Upgrades with a running link** (2.3): version check in `ensureLink()`.
9. **Node 20** has no stable global `WebSocket` (use `ws`); `fetch` and the needed crypto are fine.
10. **Windows**: no POSIX modes (3); named-pipe lock semantics differ from unix sockets but `listen` still fails
    with `EADDRINUSE` while held; autostart via Task Scheduler instead of launchd/systemd.
11. **Laptop sleep**: timers stop; on wake the lease may have expired (TTL 15 min, ADR). The link must
    re-acquire, and a 409 "online elsewhere" right after wake is likely its own old `run_id` being gone: retry
    with the same `run_id` before suggesting `--takeover`.
12. **Tests**: new link tests need a fake relay (local `ws` server) and, for RTDB, the Firebase emulator (Java,
    heavy): gate those behind an env var so `npm test` stays hermetic and fast.
