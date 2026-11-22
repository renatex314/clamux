import type { CipherState } from "./cipher-state.js";
import { MAX_MESSAGE, TAGLEN } from "./crypto.js";
import { NoiseError } from "./errors.js";
import type { SplitResult } from "./handshake-state.js";

/** Protocol v1 §4: each CipherState rekeys after every 10,000 messages it has processed. */
export const REKEY_EVERY = 10_000n;
const EMPTY = new Uint8Array(0);

/**
 * A transport channel after the handshake. Messages must be decrypted in the order they were sent, exactly once:
 * a replayed, reordered, truncated or tampered message fails, and **any** failure breaks the channel for good
 * (protocol v1 §3: a dropped connection starts a new handshake, never resumes a CipherState).
 */
export class Transport {
  private broken = false;
  readonly handshakeHash: Uint8Array;
  readonly remoteStatic: Uint8Array;
  private readonly send: CipherState | null;
  private readonly recv: CipherState | null;

  constructor(split: SplitResult) {
    this.send = split.send;
    this.recv = split.recv;
    this.handshakeHash = split.handshakeHash;
    this.remoteStatic = split.remoteStatic;
  }

  encrypt(plaintext: Uint8Array): Uint8Array {
    return this.guard(() => {
      if (!this.send) throw new NoiseError("BAD_STATE", "one-way channel: this side can only receive");
      if (plaintext.length > MAX_MESSAGE - TAGLEN) throw new NoiseError("BAD_MESSAGE", "message over 65535 bytes");
      const out = this.send.encryptWithAd(EMPTY, plaintext);
      if (this.send.nonce % REKEY_EVERY === 0n) this.send.rekey();
      return out;
    });
  }

  decrypt(ciphertext: Uint8Array): Uint8Array {
    return this.guard(() => {
      if (!this.recv) throw new NoiseError("BAD_STATE", "one-way channel: nothing to receive");
      if (ciphertext.length > MAX_MESSAGE) throw new NoiseError("BAD_MESSAGE", "message over 65535 bytes");
      const out = this.recv.decryptWithAd(EMPTY, ciphertext);
      if (this.recv.nonce % REKEY_EVERY === 0n) this.recv.rekey();
      return out;
    });
  }

  /** Zeroes both CipherStates and breaks the channel (every later call is BROKEN). Idempotent. */
  destroy(): void {
    this.broken = true;
    this.send?.destroy();
    this.recv?.destroy();
  }

  private guard<T>(fn: () => T): T {
    if (this.broken) throw new NoiseError("BROKEN", "channel failed earlier");
    try {
      return fn();
    } catch (e) {
      this.broken = true;
      throw e;
    }
  }
}

// Nothing in this process can patch the class afterwards (e.g. swap `generateEphemeral` for a fixed key): the
// prototype and the constructor are frozen. testing.ts subclasses it, which freezing does not prevent.
Object.freeze(Transport.prototype);
Object.freeze(Transport);
