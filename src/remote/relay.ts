/**
 * The relay's auth API (clamux-back `src/http/auth.ts`, protocol v1 §0): login with the Google ID token, refresh,
 * logout. Error bodies are `{ "error": "<code>" }`; nothing else from a response is ever shown.
 */
import { RemoteError } from "./errors.js";
import { safeCode } from "./oauth.js";

const HTTP_TIMEOUT_MS = 15_000;
/** Shorter for refresh, so the one retry still lands inside the relay's 20 s grace window. */
export const REFRESH_TIMEOUT_MS = 8_000;

export interface RelayTokens {
  accountId: string;
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
}

/** No answer at all (connection failed, reset or timed out): the request may or may not have been processed. */
export class RelayNetworkError extends RemoteError {
  constructor(host: string) {
    super("UNREACHABLE", `could not reach the relay (${host})`);
  }
}

/**
 * A relay answer other than success: the HTTP status, the `error` code, the rest of the JSON body (for the extra
 * fields some errors carry, e.g. `online` or `renewedAt`: callers read only what they expect) and `Retry-After`.
 */
export class RelayHttpError extends RemoteError {
  constructor(
    readonly status: number,
    readonly errorCode: string,
    readonly body: Record<string, unknown> = {},
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(status === 401 ? "SESSION_ENDED" : "UNREACHABLE", `the relay answered ${status} (${errorCode})`);
  }
}

export interface CallInit {
  method: string;
  body?: unknown;
  /** Access token (Authorization: Bearer). */
  token?: string;
  timeoutMs?: number;
}

/** One request to the relay; JSON in and out. Throws RelayNetworkError (no answer) or RelayHttpError (>= 400). */
export async function relayCall(relayUrl: string, path: string, init: CallInit): Promise<{ status: number; json: unknown }> {
  let r: Response;
  try {
    r = await fetch(`${relayUrl}${path}`, {
      method: init.method,
      headers: {
        accept: "application/json",
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(init.timeoutMs ?? HTTP_TIMEOUT_MS),
      redirect: "error", // tokens never follow a redirect
    });
  } catch {
    throw new RelayNetworkError(new URL(relayUrl).host);
  }
  let json: unknown = null;
  let text: string;
  try {
    text = await r.text();
  } catch {
    // a body cut off mid-way is a lost answer too
    throw new RelayNetworkError(new URL(relayUrl).host);
  }
  if (text !== "") {
    try {
      json = JSON.parse(text);
    } catch {
      if (r.status < 400) throw new RelayNetworkError(new URL(relayUrl).host); // half a JSON body
    }
  }
  // An empty body (204, the push's 202) is a complete answer.
  if (r.status >= 400) {
    const body = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
    const code = "error" in body ? safeCode(body.error) : "unknown";
    const ra = Number(r.headers.get("retry-after"));
    throw new RelayHttpError(r.status, code, body, Number.isFinite(ra) && ra >= 0 ? ra : null);
  }
  return { status: r.status, json };
}

function asTokens(json: unknown): RelayTokens {
  const t = json as Partial<RelayTokens> | null;
  if (
    !t || typeof t.accountId !== "string" || typeof t.accessToken !== "string" || typeof t.refreshToken !== "string" ||
    typeof t.accessTokenExpiresAt !== "string" || typeof t.refreshTokenExpiresAt !== "string" ||
    Number.isNaN(Date.parse(t.accessTokenExpiresAt))
  ) {
    throw new RemoteError("UNREACHABLE", "the relay sent an unexpected answer");
  }
  return {
    accountId: t.accountId,
    accessToken: t.accessToken,
    accessTokenExpiresAt: t.accessTokenExpiresAt,
    refreshToken: t.refreshToken,
    refreshTokenExpiresAt: t.refreshTokenExpiresAt,
  };
}

/** POST /v1/auth/google with kind "instance". */
export async function relayLogin(
  relayUrl: string,
  body: { idToken: string; clientId: string; publicKey: string },
): Promise<RelayTokens> {
  try {
    return asTokens((await relayCall(relayUrl, "/v1/auth/google", { method: "POST", body: { ...body, kind: "instance" } })).json);
  } catch (e) {
    if (!(e instanceof RelayHttpError)) throw e;
    switch (e.errorCode) {
      case "client_conflict":
        throw new RemoteError("REJECTED", "this instance's key is already registered to another account; run `clamux remote logout --forget-instance` and log in again");
      case "client_revoked":
        throw new RemoteError("REJECTED", "this instance was revoked; run `clamux remote logout --forget-instance` and log in again");
      case "client_limit":
        throw new RemoteError("REJECTED", "your account has too many registered instances; revoke old ones first");
      case "unauthorized":
        throw new RemoteError("LOGIN_FAILED", "the relay did not accept the Google login (wrong account, expired or not bound to this instance)");
      default:
        throw e;
    }
  }
}

/** POST /v1/auth/refresh. A 401 means the session is over (revoked, expired or reused). */
export async function relayRefresh(relayUrl: string, refreshToken: string): Promise<RelayTokens> {
  return asTokens((await relayCall(relayUrl, "/v1/auth/refresh", { method: "POST", body: { refreshToken }, timeoutMs: REFRESH_TIMEOUT_MS })).json);
}

/** POST /v1/auth/logout: revokes the whole family; idempotent (204). */
export async function relayLogout(relayUrl: string, refreshToken: string): Promise<void> {
  await relayCall(relayUrl, "/v1/auth/logout", { method: "POST", body: { refreshToken } });
}

