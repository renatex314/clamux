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

/** A relay answer other than success: the HTTP status and the `error` code. */
export class RelayHttpError extends RemoteError {
  constructor(readonly status: number, readonly errorCode: string) {
    super(status === 401 ? "SESSION_ENDED" : "UNREACHABLE", `the relay answered ${status} (${errorCode})`);
  }
}

async function call(relayUrl: string, path: string, init: { method: string; body?: unknown; timeoutMs?: number }): Promise<{ status: number; json: unknown }> {
  let r: Response;
  try {
    r = await fetch(`${relayUrl}${path}`, {
      method: init.method,
      headers: {
        accept: "application/json",
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(init.timeoutMs ?? HTTP_TIMEOUT_MS),
      redirect: "error", // tokens never follow a redirect
    });
  } catch {
    throw new RelayNetworkError(new URL(relayUrl).host);
  }
  let json: unknown = null;
  if (r.status !== 204) {
    try {
      json = await r.json();
    } catch {
      // a body cut off mid-way is a lost answer too
      if (r.status < 400) throw new RelayNetworkError(new URL(relayUrl).host);
    }
  }
  if (r.status >= 400) {
    const code = json && typeof json === "object" && "error" in json ? safeCode((json as { error: unknown }).error) : "unknown";
    throw new RelayHttpError(r.status, code);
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
    return asTokens((await call(relayUrl, "/v1/auth/google", { method: "POST", body: { ...body, kind: "instance" } })).json);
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
  return asTokens((await call(relayUrl, "/v1/auth/refresh", { method: "POST", body: { refreshToken }, timeoutMs: REFRESH_TIMEOUT_MS })).json);
}

/** POST /v1/auth/logout: revokes the whole family; idempotent (204). */
export async function relayLogout(relayUrl: string, refreshToken: string): Promise<void> {
  await call(relayUrl, "/v1/auth/logout", { method: "POST", body: { refreshToken } });
}

