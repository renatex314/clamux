/**
 * TEST ONLY. Handshakes with fixed ephemeral keys, for the official and our own test vectors. A fixed ephemeral key
 * destroys forward secrecy and, reused, the confidentiality of the channel. This module is built only by
 * `tsup.test.config.ts` into `dist-test/` (never published, never imported by src/); the published `dist/` has no
 * way to fix an ephemeral key.
 */
import type { CipherState as CipherStateT } from "./cipher-state.js";
import { keyPairFromSecret, type KeyPair } from "./crypto.js";
import { NoiseError } from "./errors.js";
import { HandshakeState, type HandshakeOptions, type SplitResult } from "./handshake-state.js";
import { Transport } from "./transport.js";

export { CipherState, MAX_NONCE } from "./cipher-state.js";

/** A HandshakeState whose `e` tokens take the given keys, in order; one more `e` than given is an error. */
class FixedEphemeralHandshake extends HandshakeState {
  readonly #queue: KeyPair[];

  constructor(opts: HandshakeOptions, ephemerals: KeyPair[]) {
    super(opts);
    this.#queue = [...ephemerals];
  }

  /** Fixed ephemerals not used yet. */
  get remainingEphemerals(): number {
    return this.#queue.length;
  }

  protected override generateEphemeral(): KeyPair {
    const kp = this.#queue.shift();
    if (!kp) throw new NoiseError("BAD_STATE", "no fixed ephemeral left");
    return kp;
  }
}

export function createHandshakeWithEphemeral(opts: HandshakeOptions, ephemeralSecret: Uint8Array): FixedEphemeralHandshake {
  return new FixedEphemeralHandshake(opts, [keyPairFromSecret(ephemeralSecret)]);
}

/** A transport over CipherStates the test built itself (e.g. to check rekey against the spec formula). */
export function transportFrom(send: CipherStateT | null, recv: CipherStateT | null): Transport {
  const split: SplitResult = { send, recv, handshakeHash: new Uint8Array(32), remoteStatic: new Uint8Array(32) };
  return new Transport(split);
}
