export type NoiseErrorCode =
  /** A key of the wrong size, or an invalid (low-order) public key. */
  | "BAD_KEY"
  /** Authentication failed: wrong key, wrong prologue/psk, tampered, truncated, replayed or reordered message. */
  | "DECRYPT_FAILED"
  /** The 64-bit nonce is exhausted (2^64-1 is reserved); a new handshake is needed. */
  | "NONCE_EXHAUSTED"
  /** Message over 65535 bytes, or shorter than the pattern requires. */
  | "BAD_MESSAGE"
  /** Call out of order (writing when it is the peer's turn, splitting before the end...). */
  | "BAD_STATE"
  /** An earlier error broke this handshake or channel; it stays unusable. */
  | "BROKEN"
  | "INVALID";

export class NoiseError extends Error {
  constructor(readonly code: NoiseErrorCode, message: string) {
    super(message);
    this.name = "NoiseError";
  }
}

// Nothing in this process can patch the class afterwards (e.g. swap `generateEphemeral` for a fixed key): the
// prototype and the constructor are frozen. testing.ts subclasses it, which freezing does not prevent.
Object.freeze(NoiseError.prototype);
Object.freeze(NoiseError);
