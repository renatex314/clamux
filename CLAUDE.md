# clamux - notes for coding agents

TypeScript (ESM, Node >= 20) CLI + SDK + MCP server that runs Claude Code / agy sessions in detached pty hosts.
User-facing docs are in `README.md` (the "How it works" and "Development" sections explain the architecture and the
source layout). Plans for the clamux-mobile relay link: `docs/relay-integration.md`.

## Hard rules

This machine also runs the **installed** clamux (global npm package, data in `~/.clamux`) that real people and other
agents depend on. A checkout of this repo is a separate, *work* clamux. Never mix them:

- **Never** `npm link`, `npm i -g`, `npm publish`, or symlink `dist/cli.js` onto the `PATH` (the README's
  "Development" section suggests `ln -s`/`npm link`: that is for humans, not for agents). Run the work build only as
  `node dist/cli.js ...` or through the tests.
- **Never touch `~/.clamux`** or the real sessions in it: no `kill`, `forget`, `clean`, `resume --all`, no
  reading/writing files there, no MCP `clamux` tools pointed at the real install from tests.
- **Always run the work build isolated by `HOME`**: `HOME=$(mktemp -d)` (and `USERPROFILE` on Windows), plus a fake
  `claude`/`agy` on `PATH`. `CLAMUX_HOME` alone is **not** isolation: it only moves `~/.clamux` (`src/paths.ts:7`),
  while `setup`/`setup --remove` write `~/.claude`, `~/.gemini/config/skills` and `~/.gemini/config/hooks.json`
  (`src/setup.ts`, `src/sessions.ts:68-76`, pointing real agy sessions at this work build) and `account ...` writes
  `~/.claude`/`.claude.json` (`src/accounts.ts`). Never run `setup`, `setup --remove` or `account login|add` with the
  real `HOME`. Also drop the parent's session variables:
  `CLAMUX_NAME`, `CLAMUX_ID`, `CLAMUX_NOTIFY` (set when you are yourself running inside a clamux session) and
  `CLAMUX_HOME`.
- No `git push`, PRs or releases without an explicit OK from the human, each time.
- Secrets (OAuth client secrets, tokens, keys) never go in git, test fixtures, logs or prompts.

## Build and test

```bash
npm ci
npm run typecheck          # tsc --noEmit (strict, noUncheckedIndexedAccess)
npm run build              # tsup -> dist/cli.js + dist/index.js (+ lazily loaded chunks), tsc -> dist/index.d.ts
npm test                   # build, then node --test "test/*.test.mjs" (~50 s, real ptys)
```

Run the suite from a clean environment so nothing from your own session leaks in:

```bash
T=$(mktemp -d) && env -i PATH="$PATH" HOME="$T" TMPDIR="${TMPDIR:-/tmp}" LANG=en_US.UTF-8 TERM=xterm-256color npm test; rm -rf "$T"
```

Do **not** set `CLAMUX_HOME` for `npm test`: each test file isolates by `HOME` and expects data under
`$HOME/.clamux`; a `CLAMUX_HOME` from the environment overrides that and ~13 tests fail.

How the tests isolate themselves (copy this for new tests):
- Each file makes `/tmp/clx-XXXX` (short path: unix socket paths are limited to ~100 bytes) and points
  `HOME`/`USERPROFILE` at it, so `paths.ts` resolves `HOME_DIR` to `<tmp>/.clamux` (`test/sdk.test.mjs:11-29`).
- A `claude` and an `agy` shim in `<tmp>/bin` (first on `PATH`) run `test/fake-claude.mjs` / `test/fake-agy.mjs`,
  which draw a fake TUI and report lifecycle events through the real `clamux hook`, so state changes are real.
  `FAKE_WORK_MS`, `FAKE_BRACKETED`, `FAKE_NO_TRANSCRIPT` tune them.
- `CLAMUX_CLI` points the fakes at the built `dist/cli.js`. Tests import `../dist/index.js`, so always build first
  (`npm test` does).
- `test/mcp.test.mjs` and `test/setup.test.mjs` spawn `dist/cli.js` with the same isolated `HOME`/`PATH` in `env`.
- `after()` kills every live session it created and deletes the temp dir. If a run is interrupted, check
  `ps -axo pid,command | grep '<worktree>/dist/cli.js host'` and kill only those processes.

## Code conventions

- ESM with explicit `.js` import specifiers; 2-space indent, double quotes, semicolons, ~120-char lines. No linter:
  match the surrounding code. Comments explain *why*, in plain English.
- Library functions return `Result` (`{ ok: true } | { ok: false, code, error }`, `src/sessions.ts:32`); the SDK
  (`src/client.ts`) turns failures into `ClamuxError` with an `ErrorCode` (`src/errors.ts`); the CLI prints
  `clamux: <message>` and exits 1 (`src/cli.ts:57`).
- Every path comes from `src/paths.ts` (respects `CLAMUX_HOME`). Never hard-code `~/.clamux`.
- Files that others read concurrently are written atomically with `writeAtomic` (`src/atomic.ts`): it writes
  `<file>.<pid>.tmp`, then renames it, retrying for about 1 s on EPERM/EACCES/EBUSY (Windows refuses a rename over a
  file another process has open), and removes the temp file if it gives up. Never a bare `fs.renameSync` over a file
  others read: use `renameRetry`. Temp names must not end in `.json`.
- Anything heavy is imported lazily (`await import(...)`) so `clamux hook`, which runs on every agent event, stays
  fast; `tsup.config.ts` keeps chunks split for this.
- Child processes get `childEnv()` (`src/env.ts`), which strips the parent Claude Code instance's variables.
- Cross-platform: macOS, Linux and Windows (named pipes instead of unix sockets, `.cmd` shims, ConPTY). Keep
  `process.platform === "win32"` branches working even if you cannot test them.
- Tests use `node:test` + `node:assert/strict` in `test/*.test.mjs`, against the built `dist/`.
- Commits: Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`), on a `feat/<slug>` or `fix/<slug>` branch.

## Remote access (clamux-mobile)

`src/remote/` is the opt-in remote access of ADR 0001/0002 (`clamux remote ...`). Rules:
- It is loaded only with `await import()` from the `remote` commands; `test/noise.test.mjs` checks that the static
  import graph of `dist/cli.js` and `dist/index.js` never reaches it or `@noble/*`.
- `src/remote/noise/` implements the Noise state machine (rev. 34) over `@noble/*` (pinned exact versions). No
  primitive of our own. Any change there needs the official vectors (`test/vectors/`), our vectors
  (`test-vectors/clamux-relay-v1.json`, regenerate with `npm run vectors` and review the diff: the Kotlin app consumes
  the same file) and a security review.
- The Noise classes (`HandshakeState`, `SymmetricState`, `CipherState`, `Transport`, `NoiseError`) and their
  prototypes are `Object.freeze`d (nothing in the process can swap `generateEphemeral`; the test build's subclass still
  works). `createHandshake` refuses options it does not know: an ephemeral-key option says "this Noise API offers no way
  to fix the ephemeral key". `test/noise.test.mjs` also runs the published build against the test build (KK, IKpsk2,
  K, both directions, across the rekey).
- `src/remote/noise/testing.ts` (fixed ephemerals) is built only by `tsup.test.config.ts` into `dist-test/`
  (`npm run build:test`, part of `npm test`; gitignored, not in `files`). `src/` never imports it, and
  `src/remote/noise/index.ts` exports only types and factories, so the published build cannot fix an ephemeral.
- Login (`src/remote/{cli,config,oauth,relay,session,identity,secure-fs}.ts`): everything under `LINK_DIR`
  (`$CLAMUX_HOME/link/`) goes through `secure-fs.ts` (dir 0700, files 0600, atomic writes; files others can read are
  refused). Tokens, codes, the PKCE verifier and ID tokens are never printed or logged; errors that are not a
  `RemoteError` are shown only by type; outside text goes through `printable()`. Refresh only through
  `getAccessToken()` (serialized, one call; one immediate retry only when no answer arrived). The identity is created
  and re-checked under the session lock.
- No real OAuth client or relay exists yet: `remote.json` / `CLAMUX_RELAY_URL`, `CLAMUX_GOOGLE_CLIENT_ID`,
  `CLAMUX_GOOGLE_CLIENT_SECRET`, `CLAMUX_OAUTH_{AUTH,TOKEN}_URL`; `CLAMUX_BROWSER=none` skips opening a browser.
  No device flow (Google puts no `nonce` in it): `--no-browser` prints the link and takes the pasted callback address.
  Plain `http://` is accepted only for 127.0.0.1/localhost. `test/remote-login.test.mjs` runs fake Google and relay
  servers on 127.0.0.1.

- Link (`src/remote/{link,lease,channels,rpc,devices}.ts`, `clamux remote link run|stop|status`): one WebSocket
  `mode=link` for all devices, frames = 16-byte device id + Noise message (protocol v1 §3.1); one KK channel per
  device, keyed to the pinned key in `devices.json` (re-read on every `peer up`). The link scrubs every `CLAMUX_*` but `CLAMUX_HOME` from its environment, uses `screen()` never `attach`,
  never takes a lease over by itself (only `--takeover`, first attempt only), and logs metadata only. Nothing a
  frame, a control message or a bad `devices.json` does may throw out of the link (fail closed per channel).
  `link status|stop` and "one link per CLAMUX_HOME" go through its control socket (`control.ts`), never a pid.
  `ws` (pinned) is imported lazily.
  `test/remote-link.test.mjs` runs a fake relay and fake devices (dist-test Noise against the published one).
- RPC (`src/remote/rpc.ts`, protocol v1 §5, ADR 0002 §4): strict schemas (unknown fields -> BAD_REQUEST), ops outside
  the allow-list -> DENIED (never `forget`/`clean`/`attach`/`clone`). `send`: ≤ 16,000 chars, CR LF/CR -> LF, tab ->
  4 spaces, any other control char or lone surrogate refused; BUSY while working/waiting unless `force: true`
  (BUSY only means that; more than 16 requests in flight on a channel get RATE).
  `press`: named keys of `PRESS_KEYS` only, ≤ 16. `create`: only `name|group|dir|agent`; `dir` absolute, no `.`/`..`
  segment, existing, realpath inside the home or the group's own dir; default the group's dir, else the home; the
  session inherits the link's scrubbed environment (the integration test checks it). At most
  `MAX_REMOTE_SESSIONS` (20) live sessions made by the remote channel per link (kill frees; resume and rename follow
  the count) and `MIN_CREATE_INTERVAL_MS` (5 s) between creates, else RATE with `reason` `sessions_cap` |
  `create_interval` (and `in_flight` for the 16-pending cap): the app switches on `reason`, never on the message; a group whose folder is a filesystem root
  is DENIED. Remote names are `REMOTE_NAME` (first char alphanumeric); the local `validName` is unchanged.
  `CLAMUX_TEST_REMOTE_CREATE_INTERVAL_MS` (tests; only lowers, read before the scrub). `subscribe {states, screen}`:
  one subscription (so one screen) per channel, polled every 500 ms, a screen event only when it changed; stopped by
  `unsubscribe` and whenever the channel goes away. Errors carry fixed messages (no local text). The link logs
  `rpc <op> [<session>]: ok|<code>` for actions and failures, never arguments. An action is never repeated.
- Pairing (`src/remote/{pairing,commands}.ts`, `clamux remote pair`): refuses inside a clamux session; opens the
  window, draws the QR (`uqr`, pinned; the psk is never printed as text) and hands window + psk to the link over the
  control socket (starting a temporary link if none runs). The link answers IKpsk2; after the user's yes it sends
  msg2 and waits (30 s) for the phone's first transport message `{"v":1,"ack":true}` (proof of the psk, protocol
  v1 §4); only then `POST /v1/pairings` and the pin. No/bad ack: nothing confirmed or pinned.
  `pair` asks the link first (`pair-begin`): a pairing in progress is refused before any window or QR; when the
  `pair` client disconnects mid-pairing, the link ends it and closes the window on the relay. The reservation holds
  until that DELETE is done (link side: `pairWindowClosing`; `pair` side: it closes its link socket after its DELETE).
  `--show-link` (opt-in) also prints the `clamux://pair` link with a "one-time secret, do not share" warning; it is
  refused with `CLAUDECODE` set (inside Claude Code the output goes to the conversation).
  The handshake's `destroy()` zeroes psk/ephemeral/state at the end. `devices revoke` unpins first, tells the link
  (`revoked` on the control socket) to drop the open channel, then the relay. `instances [release]`.
- Account deletion (`src/remote/account.ts`, `clamux remote account delete [--no-browser | --local-only]`, protocol
  v1 §0.3): refused when `CLAMUX_NAME` or `CLAUDECODE` is set (an agent could type the word), then needs a terminal.
  Explains, then asks to type `DELETE` (exact; anything else cancels before anything is asked of Google or the relay).
  Freshness is a server-issued single-use challenge: `POST /v1/accounts/me/deletion-challenge` (Bearer) ->
  `{challenge, expiresAt}`; a new Google sign-in (`prompt=login`, `max_age=0`) whose nonce is `deleteNonce(accountId, challenge)`
  (vector in `test-vectors/clamux-relay-v1.json`, `delete_account_nonce`); `DELETE /v1/accounts/me {idToken,
  challenge}` (45 s, no bearer). `auth_time` is required for an instance (we ask `max_age=0`): present and within 5 min of now in
  both directions (only the app may omit it); the e-mail must match the stored login. A retry starts again from a new challenge. **Nothing local
  is touched until the relay answers 200 `deleted: true`**; 503/no answer/401/429/other answers keep every file. The one
  exception is a 503 with `deletion: "pending"` (the relay REGISTERED it and finishes by itself): said so, "no need to
  repeat" and "within 1 hour" (the relay's `completesWithinMinutes`, 60 today, is respected when it is a whole number of
  minutes from 1 to 1440), and the local side goes the same way; a 503 without that field says "nothing was deleted". The challenge's
  5 minutes are measured on the local clock from when it arrived (`CLAMUX_TEST_DELETE_CHALLENGE_MS`, tests, only
  shorter), not by the relay's `expiresAt`. Then:
  stop the link, remove the autostart, delete `LINK_DIR` (`remote.json` lives outside it and stays). `--local-only`
  is that last step alone (same typed word, no sign-in, no relay call, works without a login): the way out when the
  account is already gone (a lost answer, a deletion from the phone). Tokens and ID tokens are never printed.
  `test/remote-account.test.mjs` (fake Google and relay, node-pty for the terminal).
- Autostart (`src/remote/autostart.ts`, `remote enable --autostart|disable`): launchd / systemd --user / Task
  Scheduler, named per CLAMUX_HOME. The service-manager call is a parameter: tests use the plan and a fake runner in
  the temp HOME; never install or call `launchctl`/`systemctl`/`schtasks` from a test.
- Control socket (`control.ts`): directory must be ours and 0700, the socket ours and not a symlink (checked by
  client and server); long paths go to `$XDG_RUNTIME_DIR`/`os.tmpdir()`; lines over 16 KB cut the connection.
- Service restarts: launchd (`KeepAlive`/`SuccessfulExit=false`) and systemd (`Restart=on-failure`) restart a link that
  exits non-zero every 30 s. What only the person can fix (not logged in, no stored login, session ended, access cut
  by REVOKED) is logged, and `link run` exits **3** (`LINK_EXIT_NEEDS_LOGIN`; documented in `remote help`); under the
  autostart service it exits **0**. The generated service files set `CLAMUX_LINK_SERVICE=1` (launchd
  `EnvironmentVariables`, systemd `Environment=`, the Windows script's `set`) and the systemd unit adds
  `RestartPreventExitStatus=3`. The link reads `CLAMUX_LINK_SERVICE` **before** `scrubEnv()`, which then drops it, so it
  never reaches a session (the clean-environment test runs with it set). Other fatal ends (lost lease, ...) exit 1.
- Link + doorbell: with Firebase configured the link holds the lease and the doorbell and opens the WebSocket only on
  a ring or a pairing; it closes it after 2 min without devices (`CLAMUX_TEST_LINK_IDLE_MS` for tests, read before
  the env scrub). Without Firebase it stays connected (old behaviour). 402/4402 -> "subscription needed", wait 15 min
  (refresh first), no reconnect loop; 4401 + `REVOKED` -> stop and ask for `clamux remote login` (protocol v1 §0.1).
- Push (`src/remote/push.ts`, protocol v1 §6/§6.1): working -> idle ("done") and -> waiting from a session poll that
  also notices a state that began again between polls; Noise_K `push||instance||device`, 256-byte padded plaintext,
  `POST /v1/push {device,c,runId}`; seq = max(last+1, now ms) allocated and saved in devices.json under its lock
  before sending; no push to a device with an open KK channel. After a 409 `no_fcm_token`, no push to that device
  until it connects again or 1 h passes. 202/204 have an empty body (`relayCall` accepts it).
  One push per (session, kind) per 10 s; a delegation that ends in the same idle period is no "done". A push 404
  never unpins: it marks the device `relayUnknown` (no more pushes; shown by `devices`), cleared by the next KK.
- Subscription (`clamux remote subscribe [basic|pro] | --manage | --plan p`, protocol v1 §0.2, `commands.ts`):
  Checkout must be https on `checkout.stripe.com`, the Portal on `billing.stripe.com` (default port, no userinfo).
  The Portal link is a personal, short-lived login: printed only with `--no-browser` (with a warning), never when
  the browser opens it. Polls the checkout status every 1.5 s (429 Retry-After respected, 5xx backoff), refreshes
  the token when active. `CLAMUX_TEST_SUBSCRIBE_POLL_MS` (≥ 1000) and `CLAMUX_TEST_PUSH_GROUP_MS` must be finite
  and positive, else the default.
- Doorbell (`src/remote/wake.ts`, protocol v1 §3.2, ADR 0002 §3): `startWakeListener()` is a standalone module the
  link wires in (relay custom token -> Identity Toolkit ID token -> RTDB `text/event-stream`; polling fallback after
  5 min; closes when the lease signal aborts). Firebase settings: `remote.json` `firebase.{apiKey,rtdbUrl,...}` or
  `CLAMUX_FIREBASE_{API_KEY,RTDB_URL,RTDB_NS,IDENTITY_URL,SECURETOKEN_URL}` (`loadFirebaseConfig`). Tokens stay in
  memory (the Firebase refresh token is never persisted) and the stream URL (`?auth=`) is never logged.
  Only the stream follows redirects (`streamRedirect`: 307/302, https, RTDB host, origin only, ≤ 2 hops, logged as
  "redirected"); `rtdbUrl` must be an RTDB host (http only for the emulator, with a namespace). Tokens after drops:
  at most one per 3 min; malformed-event log: once a minute.
  `test/remote-wake.test.mjs` uses fake relay/Auth/RTDB servers; `test/remote-wake-emu.test.mjs` runs against the
  Firebase Emulator from clamux-back (`scripts/emu.sh exec ...`, see the file header) and is skipped otherwise.

## Known flaky test

The test "a session whose claude cannot start fails with HOST_FAILED" (`test/sdk.test.mjs:258`) fails often on
macOS (2 of 2 clean full-suite runs, 1 of 5 runs alone, at v0.10.0): node-pty does not throw synchronously for a missing executable, so the host
can register (`src/host.ts:344`) before the agent's exit is noticed, and `createSession` reports success. Rerun it
alone with `node --test --test-name-pattern="cannot start" test/sdk.test.mjs` before blaming your change.
