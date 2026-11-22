/**
 * Google login for an installed app (ADR 0001 "Login"): authorization code + PKCE with a loopback redirect
 * (RFC 8252). On a machine without a browser (`--no-browser`), the user opens the printed URL on another device and
 * pastes back the `http://127.0.0.1:.../callback?...` address it lands on: same PKCE, `state` and `nonce`. (The
 * device flow was dropped: Google does not put the `nonce` in its ID tokens and needs a "TV" client for it.)
 * The protocol v1 §0 `nonce` binds the ID token to this instance's client id and public key.
 *
 * Never printed or logged: the authorization code, the PKCE verifier, the ID token, the redirect URL that carries
 * the code. The authorization URL (no secret in it) is printed so the user can open it by hand.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import readline from "node:readline";
import type { AddressInfo } from "node:net";
import type { RemoteConfig } from "./config.js";
import { RemoteError } from "./errors.js";
import { system32 } from "./windows.js";

export const SCOPE = "openid email";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");

/** An OAuth error code from the other side, reduced to safe characters before it reaches the terminal. */
export const safeCode = (v: unknown) => String(v).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64) || "unknown";

/** RFC 7636: 32 random bytes as the verifier, S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64u(crypto.randomBytes(32));
  return { verifier, challenge: b64u(crypto.createHash("sha256").update(verifier, "ascii").digest()) };
}

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** The claims of an ID token, without verifying it: that is the relay's job. Used only for early, clear errors. */
export function idTokenClaims(idToken: string): Record<string, unknown> {
  const part = idToken.split(".")[1];
  try {
    const v = JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as unknown;
    if (v && typeof v === "object") return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new RemoteError("LOGIN_FAILED", "Google returned an ID token that cannot be read");
}

function checkNonce(idToken: string, nonce: string): string {
  const claims = idTokenClaims(idToken);
  if (typeof claims.nonce !== "string" || !sameString(claims.nonce, nonce)) {
    throw new RemoteError("LOGIN_FAILED", "the Google ID token is not bound to this instance (nonce mismatch)");
  }
  return idToken;
}

interface TokenResponse {
  id_token?: string;
  error?: string;
  interval?: number;
}

/** POST a form to the token endpoint. Error bodies are reduced to their `error` code: nothing else is shown. */
async function postForm(url: string, form: Record<string, string>): Promise<{ status: number; body: TokenResponse }> {
  let r: Response;
  try {
    r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      redirect: "error",
    });
  } catch {
    throw new RemoteError("UNREACHABLE", `could not reach ${new URL(url).host}`);
  }
  let body: TokenResponse = {};
  try {
    body = (await r.json()) as TokenResponse;
  } catch {
    // keep {}
  }
  return { status: r.status, body: typeof body === "object" && body !== null ? body : {} };
}

const clientAuth = (cfg: RemoteConfig["google"]) => ({
  client_id: cfg.clientId,
  ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}),
});

/**
 * The command that opens `url` in the default browser. Windows: rundll32 by absolute path (never searched in the
 * current directory) and no shell (`start` would split the URL at each &). macOS/Linux: `open`/`xdg-open` from PATH,
 * which does not include the current directory.
 */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") return [system32("rundll32.exe", env), ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

/** Opens `url` in the default browser; failures are ignored (the URL is also printed). CLAMUX_BROWSER=none: never. */
export function openBrowser(url: string): void {
  if (process.env.CLAMUX_BROWSER === "none") return;
  const [cmd, args] = browserCommand(url);
  try {
    const p = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true });
    p.on("error", () => {});
    p.unref();
  } catch {
    // printed anyway
  }
}

export interface LoopbackOptions {
  google: RemoteConfig["google"];
  nonce: string;
  /** Shows a line to the user (stdout). */
  print: (line: string) => void;
  /** Do not open a browser here; also accept the redirect address pasted on `input`. */
  noBrowser?: boolean;
  /** Where pasted redirect addresses come from (default: stdin), with `noBrowser`. */
  input?: NodeJS.ReadableStream;
  timeoutMs?: number;
  /**
   * A sign-in the person has to do again right now (account deletion, protocol v1 §0.3): `prompt=login` and
   * `max_age=0`, so Google includes a fresh `auth_time` in the ID token.
   */
  reauth?: boolean;
}

const PAGE = (msg: string) =>
  `<!doctype html><meta charset="utf-8"><title>clamux</title><p style="font-family:sans-serif">${msg}</p>`;

type Callback = { kind: "code"; code: string } | { kind: "bad-state" } | { kind: "error"; error: string };

/** Reads a callback's query. A wrong `state` is reported as such and never fails the login by itself. */
function readCallback(params: URLSearchParams, state: string): Callback {
  if (!sameString(params.get("state") ?? "", state)) return { kind: "bad-state" };
  const error = params.get("error");
  const code = params.get("code");
  if (error || !code) return { kind: "error", error: error ?? "no_code" };
  return { kind: "code", code };
}

/**
 * Authorization code + PKCE with a one-shot HTTP server on 127.0.0.1 (random port). A callback with a wrong `state`
 * gets a 400 and is otherwise ignored (a stale tab, or someone poking the port): the login keeps waiting for the
 * right one, until the timeout.
 */
export async function loopbackLogin(opts: LoopbackOptions): Promise<string> {
  const { google, nonce, print } = opts;
  const { verifier, challenge } = pkcePair();
  const state = b64u(crypto.randomBytes(32));

  let settle!: { ok: (code: string) => void; fail: (e: RemoteError) => void };
  const result = new Promise<string>((ok, fail) => (settle = { ok, fail }));
  const accept = (cb: Callback): "done" | "bad-state" => {
    if (cb.kind === "bad-state") return "bad-state";
    if (cb.kind === "error") settle.fail(new RemoteError("LOGIN_FAILED", `Google login failed (${safeCode(cb.error)})`));
    else settle.ok(cb.code);
    return "done";
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const reply = (status: number, msg: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close" });
      res.end(PAGE(msg));
    };
    if (req.method !== "GET" || u.pathname !== "/callback") return reply(404, "Not found.");
    const cb = readCallback(u.searchParams, state);
    if (accept(cb) === "bad-state") {
      return reply(400, "This login link does not match the one clamux is waiting for. Use the link clamux printed.");
    }
    reply(cb.kind === "code" ? 200 : 400, cb.kind === "code" ? "Logged in. You can close this tab and go back to the terminal." : "Login was not completed. You can close this tab.");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  const timer = setTimeout(
    () => settle.fail(new RemoteError("TIMEOUT", "the login was not completed in time; run it again")),
    opts.timeoutMs ?? LOGIN_TIMEOUT_MS,
  );

  // --no-browser: the browser on the other device cannot reach our 127.0.0.1, so the user pastes its address here.
  let rl: readline.Interface | undefined;
  if (opts.noBrowser) {
    rl = readline.createInterface({ input: opts.input ?? process.stdin });
    rl.on("line", (line) => {
      const text = line.trim();
      if (!text) return;
      let u: URL | null = null;
      try {
        u = new URL(text);
      } catch {
        // not a URL
      }
      if (!u || `${u.origin}${u.pathname}` !== redirectUri) {
        return print(`That is not the address clamux is waiting for (it starts with ${redirectUri}). Paste it again.`);
      }
      if (accept(readCallback(u.searchParams, state)) === "bad-state") {
        print("That address belongs to another login attempt. Paste the one from the link above.");
      }
    });
  }

  try {
    const authUrl = new URL(google.authUrl);
    for (const [k, v] of Object.entries({
      client_id: google.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: SCOPE,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      nonce,
      prompt: opts.reauth ? "login" : "select_account",
      ...(opts.reauth ? { max_age: "0" } : {}),
    })) {
      authUrl.searchParams.set(k, v);
    }
    if (opts.noBrowser) {
      print("Open this address in a browser on any device and log in with Google:");
      print(`  ${authUrl.toString()}`);
      print("The browser then fails to open a 127.0.0.1 page. Copy that page's address from the address bar and paste it here:");
    } else {
      print("Opening your browser to log in with Google. If it does not open, visit:");
      print(`  ${authUrl.toString()}`);
      openBrowser(authUrl.toString());
    }

    const code = await result;
    const { status, body } = await postForm(google.tokenUrl, {
      ...clientAuth(google),
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });
    if (status !== 200 || typeof body.id_token !== "string") {
      throw new RemoteError("LOGIN_FAILED", `Google refused the login (${safeCode(body.error ?? status)})`);
    }
    return checkNonce(body.id_token, nonce);
  } finally {
    clearTimeout(timer);
    rl?.close();
    server.closeAllConnections();
    server.close();
  }
}
