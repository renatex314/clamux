import type { CipherState } from "./cipher-state.js";
import { DHLEN, MAX_MESSAGE, TAGLEN, concat, dh, generateKeyPair, type KeyPair } from "./crypto.js";
import { NoiseError } from "./errors.js";
import { SymmetricState } from "./symmetric-state.js";

type Token = "e" | "s" | "ee" | "es" | "se" | "ss" | "psk";

interface Pattern {
  /** Keys known in advance (pre-messages), by whose key it is. */
  readonly pre: { readonly initiator: boolean; readonly responder: boolean };
  /** Message patterns, alternating initiator → responder, responder → initiator, ... */
  readonly messages: readonly (readonly Token[])[];
  readonly oneWay: boolean;
}

/** The only patterns protocol v1 uses (spec sections 7.4, 7.5, 9). */
export const PATTERNS = {
  /** `<- s ... -> e, es, ss` */
  K: { pre: { initiator: true, responder: true }, messages: [["e", "es", "ss"]], oneWay: true },
  /** `-> s <- s ... -> e, es, ss <- e, ee, se` */
  KK: { pre: { initiator: true, responder: true }, messages: [["e", "es", "ss"], ["e", "ee", "se"]], oneWay: false },
  /** `<- s ... -> e, es, s, ss <- e, ee, se, psk` */
  IKpsk2: { pre: { initiator: false, responder: true }, messages: [["e", "es", "s", "ss"], ["e", "ee", "se", "psk"]], oneWay: false },
} as const satisfies Record<string, Pattern>;

export type PatternName = keyof typeof PATTERNS;

export const protocolName = (p: PatternName) => `Noise_${p}_25519_ChaChaPoly_SHA256`;

export interface HandshakeOptions {
  pattern: PatternName;
  initiator: boolean;
  prologue: Uint8Array;
  /** Our static key pair (every v1 pattern has one on both sides). */
  s: KeyPair;
  /** The peer's static public key, when the pattern has it as a pre-message (K, KK; IK for the initiator). */
  rs?: Uint8Array;
  /** 32-byte pre-shared key, for IKpsk2 only. */
  psk?: Uint8Array;
}

/** What `split()` gives each side: its own sending and receiving CipherStates. */
export interface SplitResult {
  /** Null for the responder of a one-way pattern (K): it can only receive. */
  send: CipherState | null;
  /** Null for the initiator of a one-way pattern (K): nothing can come back. */
  recv: CipherState | null;
  handshakeHash: Uint8Array;
  remoteStatic: Uint8Array;
}

/**
 * HandshakeState (section 5.3). Any failure breaks it for good: every later call throws BROKEN, so a caller
 * cannot keep probing a half-failed handshake. `split()` hands the transport keys out exactly once, and the
 * ephemeral key and psk are dropped as soon as the handshake completes.
 *
 * Not exported as a value from index.ts: outside code gets instances only from the factories, so it cannot
 * subclass it to override `generateEphemeral` (only testing.ts does, for the test vectors).
 */
export class HandshakeState {
  private readonly ss: SymmetricState;
  private readonly pattern: Pattern;
  private readonly initiator: boolean;
  private readonly s: KeyPair;
  private e: KeyPair | null = null;
  private rs: Uint8Array | null;
  private re: Uint8Array | null = null;
  private psk: Uint8Array | null;
  private readonly isPsk: boolean;
  private next = 0;
  private broken = false;
  private result: [CipherState, CipherState] | null = null;

  constructor(opts: HandshakeOptions) {
    const pattern = PATTERNS[opts.pattern] as Pattern | undefined;
    if (!pattern) throw new NoiseError("INVALID", "unknown pattern");
    this.pattern = pattern;
    this.initiator = opts.initiator;
    this.s = opts.s;
    this.isPsk = opts.pattern.includes("psk");
    if (this.isPsk) {
      if (opts.psk?.length !== 32) throw new NoiseError("INVALID", "this pattern needs a 32-byte psk");
      this.psk = Uint8Array.from(opts.psk);
    } else {
      if (opts.psk) throw new NoiseError("INVALID", "this pattern takes no psk");
      this.psk = null;
    }
    const remoteIsPre = this.initiator ? pattern.pre.responder : pattern.pre.initiator;
    if (remoteIsPre && opts.rs?.length !== DHLEN) throw new NoiseError("INVALID", "this pattern needs the peer's static key");
    if (!remoteIsPre && opts.rs) throw new NoiseError("INVALID", "the peer's static key arrives in the handshake");
    this.rs = opts.rs ? Uint8Array.from(opts.rs) : null;

    this.ss = new SymmetricState(protocolName(opts.pattern));
    this.ss.mixHash(opts.prologue);
    // Pre-messages: the initiator's first, then the responder's (section 7.1).
    if (pattern.pre.initiator) this.ss.mixHash(this.initiator ? this.s.publicKey : (this.rs as Uint8Array));
    if (pattern.pre.responder) this.ss.mixHash(this.initiator ? (this.rs as Uint8Array) : this.s.publicKey);
  }

  /** True when it is our turn to write. */
  get isMyTurn(): boolean {
    return !this.isComplete && (this.next % 2 === 0) === this.initiator;
  }

  get isComplete(): boolean {
    return this.next >= this.pattern.messages.length;
  }

  /** The peer's static public key, once known (from a pre-message or from the handshake). */
  get remoteStatic(): Uint8Array | null {
    return this.rs ? Uint8Array.from(this.rs) : null;
  }

  writeMessage(payload: Uint8Array = new Uint8Array(0)): Uint8Array {
    return this.guard(() => {
      if (!this.isMyTurn) throw new NoiseError("BAD_STATE", "not our turn to write");
      const parts: Uint8Array[] = [];
      for (const t of this.tokens()) {
        switch (t) {
          case "e": {
            this.e = this.generateEphemeral();
            parts.push(this.e.publicKey);
            this.ss.mixHash(this.e.publicKey);
            if (this.isPsk) this.ss.mixKey(this.e.publicKey);
            break;
          }
          case "s":
            parts.push(this.ss.encryptAndHash(this.s.publicKey));
            break;
          case "psk":
            this.ss.mixKeyAndHash(this.psk as Uint8Array);
            break;
          default:
            this.mixDh(t);
        }
      }
      parts.push(this.ss.encryptAndHash(payload));
      const msg = concat(...parts);
      if (msg.length > MAX_MESSAGE) throw new NoiseError("BAD_MESSAGE", "message over 65535 bytes");
      this.advance();
      return msg;
    });
  }

  readMessage(message: Uint8Array): Uint8Array {
    return this.guard(() => {
      if (this.isComplete || this.isMyTurn) throw new NoiseError("BAD_STATE", "not our turn to read");
      if (message.length > MAX_MESSAGE) throw new NoiseError("BAD_MESSAGE", "message over 65535 bytes");
      let off = 0;
      const take = (n: number) => {
        if (off + n > message.length) throw new NoiseError("BAD_MESSAGE", "message too short");
        const out = message.slice(off, off + n);
        off += n;
        return out;
      };
      for (const t of this.tokens()) {
        switch (t) {
          case "e": {
            this.re = take(DHLEN);
            this.ss.mixHash(this.re);
            if (this.isPsk) this.ss.mixKey(this.re);
            break;
          }
          case "s": {
            if (this.rs) throw new NoiseError("BAD_STATE", "peer static key already known");
            this.rs = this.ss.decryptAndHash(take(this.ss.hasKey() ? DHLEN + TAGLEN : DHLEN));
            break;
          }
          case "psk":
            this.ss.mixKeyAndHash(this.psk as Uint8Array);
            break;
          default:
            this.mixDh(t);
        }
      }
      // Every message of the v1 patterns is encrypted, so the payload always carries a tag.
      const rest = message.slice(off);
      if (this.ss.hasKey() && rest.length < TAGLEN) throw new NoiseError("BAD_MESSAGE", "message too short");
      const payload = this.ss.decryptAndHash(rest);
      this.advance();
      return payload;
    });
  }

  get handshakeHash(): Uint8Array {
    return this.ss.handshakeHash;
  }

  /**
   * The transport CipherStates, from our point of view. Only after the last handshake message, and only once:
   * two holders of the same CipherStates would reuse nonces.
   */
  split(): SplitResult {
    return this.guard(() => {
      if (!this.result) throw new NoiseError("BAD_STATE", "handshake not complete, or already split");
      const [c1, c2] = this.result;
      this.result = null;
      const oneWay = this.pattern.oneWay;
      return {
        send: this.initiator ? c1 : oneWay ? null : c2,
        recv: this.initiator ? (oneWay ? null : c2) : c1,
        handshakeHash: this.ss.handshakeHash,
        remoteStatic: Uint8Array.from(this.rs as Uint8Array),
      };
    });
  }

  private tokens(): readonly Token[] {
    return this.pattern.messages[this.next] as readonly Token[];
  }

  /**
   * Abandons the handshake and zeroes what it holds: psk, chaining key, the handshake CipherState's key, our
   * ephemeral and the remote one, and the transport CipherStates not handed out by `split()` yet. Every later call
   * throws BROKEN. Leaves our static key `s` alone (it belongs to the caller). Idempotent. Mirrors the Kotlin one.
   */
  destroy(): void {
    this.broken = true;
    this.psk?.fill(0);
    this.psk = null;
    this.e?.secretKey.fill(0);
    this.e = null;
    this.re = null;
    if (this.result) for (const c of this.result) c.destroy();
    this.result = null;
    this.ss.destroy();
  }

  /** A fresh ephemeral key pair for the `e` token. Overridden only by testing.ts. */
  protected generateEphemeral(): KeyPair {
    return generateKeyPair();
  }

  private advance(): void {
    this.next++;
    if (!this.isComplete) return;
    this.result = this.ss.split();
    // Nothing left needs them (best effort: JS gives no guarantee the bytes are gone).
    this.e?.secretKey.fill(0);
    this.e = null;
    this.re = null;
    this.psk?.fill(0);
    this.psk = null;
  }

  private mixDh(t: "ee" | "es" | "se" | "ss"): void {
    // Which of our keys and which of theirs (section 7.1): the first letter is the initiator's key.
    const [mine, theirs] = this.initiator ? [t[0], t[1]] : [t[1], t[0]];
    const local = mine === "e" ? this.e : this.s;
    const remote = theirs === "e" ? this.re : this.rs;
    if (!local || !remote) throw new NoiseError("BAD_STATE", `missing key for ${t}`);
    this.ss.mixKey(dh(local, remote));
  }

  private guard<T>(fn: () => T): T {
    if (this.broken) throw new NoiseError("BROKEN", "handshake failed earlier");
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
Object.freeze(HandshakeState.prototype);
Object.freeze(HandshakeState);
