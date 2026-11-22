/**
 * `clamux remote account delete` (protocol v1 §0.3, ADR 0001 B4): erases the account on the relay (and cancels the
 * subscription with a pro-rata refund), then this computer's remote identity. `--local-only` does just the second
 * part (for an account that is already gone: a lost answer, a deletion made from the phone).
 *
 * Freshness comes from a single-use challenge the relay issues (§0.3): it goes into the nonce of a new Google
 * sign-in, so a token made before the challenge cannot carry it. For an instance (this clamux) the relay also
 * requires `auth_time` (we ask `prompt=login` + `max_age=0`, so Google includes it): present and within 5 minutes
 * of now in both directions. Only the app has it optional.
 *
 * Order matters and is the whole point: nothing local is touched until the relay has answered 200 `deleted: true`.
 * Any other outcome (no answer, 5xx, 401, a Google problem, a cancelled confirmation) leaves every local file as it
 * was, so the person can simply try again. Tokens and ID tokens are never printed or logged.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";
import { LINK_DIR } from "../paths.js";
import { loadRemoteConfig } from "./config.js";
import { RemoteError } from "./errors.js";
import { idTokenClaims, loopbackLogin } from "./oauth.js";
import { RelayHttpError, RelayNetworkError, relayCall } from "./relay.js";
import { getAccessToken, loadSession } from "./session.js";
import { printable } from "./text.js";

type Print = (line: string) => void;

/** The word to type to confirm. (The e-mail was the other option: a word works without a stored e-mail.) */
export const DELETE_WORD = "DELETE";
/** The relay's limit on `auth_time`, in both directions (protocol v1 §0.3). */
export const MAX_AUTH_AGE_S = 300;
/** Refused in these environments: a person decides this, not an agent that could type DELETE for them. */
export const DELETE_IN_AGENT_MESSAGE =
  "`clamux remote account delete` does not run inside a clamux session or Claude Code: deleting the account is a decision for a person at a normal terminal";
/** The relay gives a deletion challenge 5 minutes (protocol v1 §0.3); measured here from when it arrived. */
export const CHALLENGE_WINDOW_MS = 5 * 60_000;
/** The relay talks to Stripe (refund, cancellation) before it answers: more than the usual call timeout. */
export const DELETE_TIMEOUT_MS = 45_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Protocol v1 §0.3: `b64u(SHA-256("clamux-relay/v1/delete-account" || 0x00 || accountId || 0x00 || challenge))`
 * (`accountId` and `challenge` as ASCII); not the login's nonce.
 */
export function deleteNonce(accountId: string, challenge: string): string {
  return crypto
    .createHash("sha256")
    .update(Buffer.from("clamux-relay/v1/delete-account", "ascii"))
    .update(Buffer.from([0]))
    .update(Buffer.from(accountId, "ascii"))
    .update(Buffer.from([0]))
    .update(Buffer.from(challenge, "ascii"))
    .digest("base64url");
}

export interface DeleteAccountOptions {
  noBrowser?: boolean;
  /** Only this computer's side: no sign-in, no relay call (the account may be gone already). */
  localOnly?: boolean;
  /** Where the confirmation (and, with `noBrowser`, the pasted address) is read from; default stdin. */
  input?: NodeJS.ReadableStream;
  /** For tests: whether there is a terminal (default: stdin and stdout are TTYs). */
  tty?: boolean;
  /** For tests: the clock. */
  now?: () => number;
}

function ask(input: NodeJS.ReadableStream, question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, terminal: false });
    process.stdout.write(question);
    let done = false;
    const finish = (v: string) => {
      if (done) return;
      done = true;
      rl.close();
      resolve(v);
    };
    rl.once("line", (l) => finish(l.trim()));
    rl.once("close", () => finish(""));
  });
}

/**
 * The ID token of the sign-in just done. `auth_time` is required for an instance (the relay refuses without it, fail
 * closed) and must be within 5 minutes of now in either direction.
 */
function checkFresh(idToken: string, email: string | undefined, nowMs: number): void {
  const claims = idTokenClaims(idToken);
  const authTime = claims.auth_time;
  if (typeof authTime !== "number" || !Number.isFinite(authTime)) {
    throw new RemoteError(
      "LOGIN_FAILED",
      "Google did not say when you signed in (no auth_time in the ID token), so the relay would refuse the deletion. Nothing was deleted.",
    );
  }
  const age = nowMs / 1000 - authTime;
  if (age > MAX_AUTH_AGE_S) {
    throw new RemoteError("LOGIN_FAILED", "Google reused an older sign-in instead of asking you again. Nothing was deleted; run the command again.");
  }
  if (age < -MAX_AUTH_AGE_S) {
    throw new RemoteError("LOGIN_FAILED", "Google's sign-in time is more than 5 minutes ahead of this computer's clock; check the clock. Nothing was deleted.");
  }
  if (email && typeof claims.email === "string" && claims.email.toLowerCase() !== email.toLowerCase()) {
    throw new RemoteError("LOGIN_FAILED", "you signed in with a different Google account than the one logged in here. Nothing was deleted.");
  }
}

/**
 * "within 1 hour": how long the relay says a registered deletion takes (`completesWithinMinutes` in its 503 body,
 * 60 today). A value that is not a whole number of minutes between 1 and 24 h is not believed: 1 hour.
 */
export function withinText(minutes: unknown): string {
  const m = typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440 ? minutes : 60;
  if (m % 60 === 0) return `within ${m / 60} hour${m === 60 ? "" : "s"}`;
  return `within ${m} minute${m === 1 ? "" : "s"}`;
}

function formatRefund(r: unknown): string {
  const v = r as { amount?: unknown; currency?: unknown } | null;
  if (!v || typeof v.amount !== "number" || !Number.isFinite(v.amount) || typeof v.currency !== "string") return "no refund (nothing unused to give back)";
  return `refund of ${(v.amount / 100).toFixed(2)} ${printable(v.currency.toUpperCase(), 3)} to your card`;
}

export async function deleteAccount(opts: DeleteAccountOptions, print: Print): Promise<number> {
  const input = opts.input ?? process.stdin;
  // First of all, like `pair --show-link`: not from inside a clamux session or Claude Code (an agent could type DELETE).
  if (process.env.CLAMUX_NAME || process.env.CLAUDECODE) throw new RemoteError("INVALID", DELETE_IN_AGENT_MESSAGE);
  if (!(opts.tty ?? (process.stdin.isTTY && process.stdout.isTTY))) {
    throw new RemoteError("INVALID", "`clamux remote account delete` needs an interactive terminal (it asks you to confirm)");
  }
  if (opts.localOnly) return await deleteLocalOnly(input, print);
  const cfg = loadRemoteConfig();
  for (const w of cfg.warnings) console.error(`clamux: warning: ${w}`);
  const session = loadSession(LINK_DIR);
  if (!session) throw new RemoteError("NOT_LOGGED_IN", "not logged in; run `clamux remote login` first (the deletion needs to know which account)");
  if (!UUID.test(session.accountId)) throw new RemoteError("INVALID", "the stored session is damaged; run `clamux remote login` again");
  if (session.relayUrl !== cfg.relayUrl) {
    throw new RemoteError("INVALID", "the stored session belongs to another relay than the one configured now; nothing was done");
  }

  print(`This permanently deletes your clamux remote account${session.email ? ` (${printable(session.email, 254)})` : ""}:`);
  print("  On the relay: your e-mail and Google id, every computer and phone you registered, all pairings, the");
  print("  notification tokens. Every connected phone loses access at once.");
  print("  Your subscription is canceled now and the unused part of the period is refunded (pro rata) to your card;");
  print("  no future invoice is issued.");
  print("  On this computer: the link is stopped and the folder holding this computer's remote key, the paired");
  print("  phones and the login (the `link` folder of the clamux data directory) is deleted.");
  print("  Your clamux sessions and everything else are not touched. This cannot be undone: logging in again opens a");
  print("  new, empty account.");
  const typed = await ask(input, `To go on, type ${DELETE_WORD} (capitals) and press Enter; anything else cancels: `);
  if (typed !== DELETE_WORD) {
    print("Nothing was deleted.");
    return 1;
  }

  // 1. A single-use challenge from the relay (valid 5 minutes), asked only now. It does not change anything there.
  const token = await getAccessToken(LINK_DIR, cfg.relayUrl).catch((e) => {
    if (e instanceof RemoteError && e.code === "SESSION_ENDED") {
      throw new RemoteError("SESSION_ENDED", `${e.message}. Nothing was deleted. If the account is already gone, \`clamux remote account delete --local-only\` cleans up this computer.`);
    }
    throw e;
  });
  const { challenge } = await requestChallenge(cfg.relayUrl, token);
  const now = opts.now ?? Date.now;
  const challengeAt = now(); // our own clock, not the relay's expiresAt: the two clocks need not agree
  // Tests only, and only shorter: the real 5 minutes cannot be waited for.
  const testWindow = Number(process.env.CLAMUX_TEST_DELETE_CHALLENGE_MS);
  const windowMs = Number.isFinite(testWindow) && testWindow > 0 ? Math.min(CHALLENGE_WINDOW_MS, testWindow) : CHALLENGE_WINDOW_MS;

  // 2. A new Google sign-in (the person types their password again), with the challenge in the nonce.
  print("Now Google will ask you to sign in again, to confirm it is you.");
  const idToken = await loopbackLogin({
    google: cfg.google, nonce: deleteNonce(session.accountId, challenge), print, noBrowser: Boolean(opts.noBrowser), input, reauth: true,
  });
  const nowMs = now();
  if (nowMs - challengeAt > windowMs) {
    throw new RemoteError("TIMEOUT", "the sign-in took longer than the 5 minutes the relay gives for it. Nothing was deleted; run the command again.");
  }
  checkFresh(idToken, session.email, nowMs);

  // 3. The deletion. The challenge is used up by the relay even if this fails: a retry starts from step 1.
  let answer: unknown;
  let pending = false;
  let pendingWithin = withinText(undefined);
  try {
    answer = (await relayCall(cfg.relayUrl, "/v1/accounts/me", { method: "DELETE", body: { idToken, challenge }, timeoutMs: DELETE_TIMEOUT_MS })).json;
  } catch (e) {
    if (e instanceof RelayNetworkError) {
      throw new RemoteError("UNREACHABLE", "no answer from the relay. Nothing was deleted on this computer; try again (repeating it is safe).");
    }
    if (!(e instanceof RelayHttpError)) throw e;
    if (e.status === 503 && e.body.deletion === "pending") {
      // The relay REGISTERED the deletion (Stripe was down) and finishes it by itself: cancel, refund, erase.
      pending = true;
      pendingWithin = withinText(e.body.completesWithinMinutes);
    } else if (e.status === 503) {
      throw new RemoteError("UNREACHABLE", "Stripe did not answer. Nothing was deleted; try again in a few minutes.");
    } else if (e.status === 429) {
      throw new RemoteError("REJECTED", "too many attempts; wait a minute and try again. Nothing was deleted.");
    } else if (e.status === 401 || e.status === 403) {
      throw new RemoteError(
        "REJECTED",
        "the relay refused the confirmation (the sign-in or the challenge was too old or used already, was not this account's, or the account is already deleted). " +
          "Nothing was deleted here; run the command again. If the account is already gone (for example the first answer was lost), " +
          "`clamux remote account delete --local-only` cleans up this computer.",
      );
    } else {
      throw new RemoteError("REJECTED", `the relay refused the deletion (${e.status}). Nothing was deleted.`);
    }
  }
  if (pending) {
    print(`The deletion was registered and finishes by itself ${pendingWithin} (the subscription is canceled and the unused`);
    print("part refunded); you do not need to repeat it.");
    const left = await wipeLocal(print);
    print(left
      ? `This computer's remote folder could not be fully removed (${left}); delete it by hand.`
      : "This computer's remote identity was deleted. `clamux remote login` starts over with a new account.");
    return 0;
  }
  const done = answer as { deleted?: unknown; subscriptionsCanceled?: unknown; refund?: unknown } | null;
  if (done?.deleted !== true) {
    // Not the confirmation the protocol promises: keep everything local.
    throw new RemoteError("UNREACHABLE", "the relay's answer was not a confirmation. Nothing was deleted on this computer; try again.");
  }

  // Confirmed. Only now does anything local go.
  const n = typeof done.subscriptionsCanceled === "number" && Number.isSafeInteger(done.subscriptionsCanceled) ? done.subscriptionsCanceled : 0;
  print(`Account deleted. ${n} subscription${n === 1 ? "" : "s"} canceled; ${formatRefund(done.refund)}.`);
  const leftovers = await wipeLocal(print);
  if (leftovers) {
    print(`The account is gone, but this computer's remote folder could not be fully removed (${leftovers}); delete it by hand.`);
  } else {
    print("This computer's remote identity was deleted. `clamux remote login` starts over with a new account.");
  }
  return 0;
}

/** `POST /v1/accounts/me/deletion-challenge` (Bearer): `{challenge, expiresAt}`; nothing is deleted yet. */
async function requestChallenge(relayUrl: string, token: string): Promise<{ challenge: string; expiresAt: number }> {
  try {
    const j = (await relayCall(relayUrl, "/v1/accounts/me/deletion-challenge", { method: "POST", token })).json as
      { challenge?: unknown; expiresAt?: unknown } | null;
    if (typeof j?.challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(j.challenge) || typeof j.expiresAt !== "number" || !Number.isFinite(j.expiresAt)) {
      throw new RemoteError("UNREACHABLE", "the relay sent an unexpected deletion challenge. Nothing was deleted.");
    }
    return { challenge: j.challenge, expiresAt: j.expiresAt };
  } catch (e) {
    if (e instanceof RelayNetworkError) throw new RemoteError("UNREACHABLE", "no answer from the relay. Nothing was deleted; try again.");
    if (e instanceof RelayHttpError) {
      if (e.status === 429) throw new RemoteError("REJECTED", "too many attempts; wait a minute and try again. Nothing was deleted.");
      if (e.status === 401) throw new RemoteError("SESSION_ENDED", "the relay does not accept this login any more. Nothing was deleted; if the account is already gone, `clamux remote account delete --local-only` cleans up this computer.");
      throw new RemoteError("REJECTED", `the relay would not start the deletion (${e.status}). Nothing was deleted.`);
    }
    throw e;
  }
}

/** `--local-only`: this computer's side alone, behind the same typed word. Works without a login. */
async function deleteLocalOnly(input: NodeJS.ReadableStream, print: Print): Promise<number> {
  print("This deletes only this computer's remote identity: the link is stopped and the autostart removed, and the");
  print("`link` folder of the clamux data directory (this computer's remote key, the paired phones, the login) is erased.");
  print("It does NOT delete your account on the relay or cancel your subscription: use `clamux remote account delete`");
  print("for that. Use this when the account is already gone, or to wipe this computer. Your clamux sessions are not touched.");
  const typed = await ask(input, `To go on, type ${DELETE_WORD} (capitals) and press Enter; anything else cancels: `);
  if (typed !== DELETE_WORD) {
    print("Nothing was deleted.");
    return 1;
  }
  const leftovers = await wipeLocal(print);
  print(leftovers
    ? `This computer's remote folder could not be fully removed (${leftovers}); delete it by hand.`
    : "This computer's remote identity was deleted. `clamux remote login` starts over.");
  return leftovers ? 1 : 0;
}

/** Stops the link, removes its autostart, deletes the link folder. Returns a reason if something stayed behind. */
async function wipeLocal(print: Print): Promise<string | null> {
  try {
    const { stopLink } = await import("./link.js");
    if (await stopLink()) print("The link was stopped.");
  } catch {
    // not running, or its socket is gone with the identity: the folder goes next anyway
  }
  try {
    const a = await import("./autostart.js");
    if (a.uninstall(a.currentEnv())) print("Autostart removed.");
  } catch {
    // no service manager here
  }
  try {
    fs.rmSync(LINK_DIR, { recursive: true, force: true });
  } catch (e) {
    return printable((e as NodeJS.ErrnoException).code ?? "error", 16);
  }
  return fs.existsSync(LINK_DIR) ? "still there" : null;
}
