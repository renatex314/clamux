export type RemoteErrorCode =
  /** relay URL / OAuth client missing or invalid */
  | "NOT_CONFIGURED"
  /** not logged in (no tokens) */
  | "NOT_LOGGED_IN"
  /** the relay refused the refresh token: revoked, expired or reused; log in again */
  | "SESSION_ENDED"
  /** the relay or the OAuth server could not be reached, or answered something unexpected */
  | "UNREACHABLE"
  /** Google login failed or was cancelled (access_denied, refused code, nonce mismatch...) */
  | "LOGIN_FAILED"
  /** the relay refused to register this instance (key used by another account, revoked, limit) */
  | "REJECTED"
  /** a file under the link directory has unsafe permissions or is corrupt */
  | "UNSAFE_FILE"
  | "TIMEOUT"
  | "INVALID";

/** An error whose message is ours and safe to print: never a token, a code or a URL that carries one. */
export class RemoteError extends Error {
  constructor(readonly code: RemoteErrorCode, message: string) {
    super(message);
    this.name = "RemoteError";
  }
}
