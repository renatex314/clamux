import { CipherState } from "./cipher-state.js";
import { HASHLEN, concat, hash, hkdfN } from "./crypto.js";

const EMPTY = new Uint8Array(0);

/** SymmetricState (section 5.2): chaining key, handshake hash, and the CipherState used during the handshake. */
export class SymmetricState {
  private ck: Uint8Array;
  private h: Uint8Array;
  private readonly cs = new CipherState();

  constructor(protocolName: string) {
    const name = new TextEncoder().encode(protocolName);
    if (name.length <= HASHLEN) {
      this.h = new Uint8Array(HASHLEN);
      this.h.set(name);
    } else {
      this.h = hash(name);
    }
    this.ck = Uint8Array.from(this.h);
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, tempK] = hkdfN(this.ck, ikm, 2) as [Uint8Array, Uint8Array];
    this.ck = ck;
    this.cs.initializeKey(tempK);
  }

  mixHash(data: Uint8Array): void {
    this.h = hash(concat(this.h, data));
  }

  mixKeyAndHash(ikm: Uint8Array): void {
    const [ck, tempH, tempK] = hkdfN(this.ck, ikm, 3) as [Uint8Array, Uint8Array, Uint8Array];
    this.ck = ck;
    this.mixHash(tempH);
    this.cs.initializeKey(tempK);
  }

  get handshakeHash(): Uint8Array {
    return Uint8Array.from(this.h);
  }

  hasKey(): boolean {
    return this.cs.hasKey();
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ct = this.cs.encryptWithAd(this.h, plaintext);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const pt = this.cs.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  /** Zeroes the chaining key, the handshake hash and the handshake CipherState's key. Idempotent. */
  destroy(): void {
    this.ck.fill(0);
    this.h.fill(0);
    this.cs.destroy();
  }

  /** Two CipherStates: the first for initiator → responder, the second for responder → initiator. */
  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdfN(this.ck, EMPTY, 2) as [Uint8Array, Uint8Array];
    return [new CipherState(k1), new CipherState(k2)];
  }
}

// Nothing in this process can patch the class afterwards (e.g. swap `generateEphemeral` for a fixed key): the
// prototype and the constructor are frozen. testing.ts subclasses it, which freezing does not prevent.
Object.freeze(SymmetricState.prototype);
Object.freeze(SymmetricState);
