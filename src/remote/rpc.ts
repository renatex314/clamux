/**
 * RPC inside a device's KK channel (protocol v1 §5). One `RpcConnection` per channel: requests are JSON, ids must
 * grow, only allow-listed ops run, arguments are checked by schema. This step is read-only: `list`, `get`, `groups`,
 * `screen`, `lastAnswer`; every other op of the protocol (send, press, create, ...) answers DENIED until M2.
 *
 * Replies over 60,000 bytes go in `chunk` messages: the UTF-8 bytes of the complete reply JSON, split, base64url in
 * `data`, numbered from 0, `more: false` on the last; the device joins them and parses the result as one reply.
 */
import { z } from "zod";
import { Clamux, type Session } from "../client.js";
import { ClamuxError } from "../errors.js";

/** Largest plaintext per message (protocol v1 §5). */
export const MAX_PLAINTEXT = 60_000;

type ErrorCode = "BUSY" | "NOT_FOUND" | "TIMEOUT" | "DENIED" | "BAD_REQUEST" | "INTERNAL";

const name = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
const READ_OPS = {
  list: z.strictObject({}),
  groups: z.strictObject({}),
  get: z.strictObject({ name }),
  screen: z.strictObject({ name }),
  lastAnswer: z.strictObject({ name }),
} as const;
/** In the protocol's allow-list, not enabled yet (M2). */
const LATER_OPS = new Set(["markRead", "send", "press", "create", "kill", "resume", "rename", "subscribe", "unsubscribe"]);

const request = z.strictObject({
  id: z.number().int().min(0).max(0xffff_ffff),
  op: z.string().max(32),
  args: z.record(z.string(), z.unknown()).optional(),
});

/** What a session looks like to the phone: no local transcript path or conversation id. */
export function sessionView(s: Session) {
  return {
    name: s.name, agent: s.agent, state: s.state, unread: s.unread, detail: s.detail, ageS: s.ageS, cwd: s.cwd,
    live: s.live, resumable: s.resumable, group: s.group, account: s.account, waitingOn: s.waitingOn,
  };
}

const enc = new TextEncoder();

/** The reply as one message, or as chunk messages when it is over MAX_PLAINTEXT. */
export function encodeReply(reply: object, max = MAX_PLAINTEXT): Uint8Array[] {
  const bytes = enc.encode(JSON.stringify(reply));
  if (bytes.length <= max) return [bytes];
  const id = (reply as { id: number }).id;
  // base64url grows 4/3; leave room for the JSON around `data`.
  const per = Math.floor((max - 96) * 3 / 4);
  const out: Uint8Array[] = [];
  for (let off = 0, n = 0; off < bytes.length; off += per, n++) {
    const data = Buffer.from(bytes.subarray(off, off + per)).toString("base64url");
    out.push(enc.encode(JSON.stringify({ id, chunk: n, more: off + per < bytes.length, data })));
  }
  return out;
}

export class RpcConnection {
  private lastId = -1;

  constructor(private readonly cx: Clamux = new Clamux()) {}

  /** The reply to a request refused for load (too many pending): BUSY, with its id when it has one. Its id is not used up. */
  busy(plaintext: Uint8Array): Uint8Array[] {
    let id: number | null = null;
    try {
      const v = JSON.parse(new TextDecoder().decode(plaintext)) as { id?: unknown };
      if (typeof v?.id === "number" && Number.isInteger(v.id)) id = v.id;
    } catch {
      // keep null
    }
    return encodeReply({ id, ok: false, error: { code: "BUSY", message: "too many requests in flight" } });
  }

  /** Handles one plaintext request; returns the plaintext messages to send back (in order). */
  async handle(plaintext: Uint8Array): Promise<Uint8Array[]> {
    const fail = (id: number | null, code: ErrorCode, message: string) =>
      encodeReply({ id, ok: false, error: { code, message } });
    if (plaintext.length > MAX_PLAINTEXT) return fail(null, "BAD_REQUEST", "request too large");
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
    } catch {
      return fail(null, "BAD_REQUEST", "not JSON");
    }
    const req = request.safeParse(raw);
    if (!req.success) return fail(null, "BAD_REQUEST", "malformed request");
    const { id, op } = req.data;
    if (id <= this.lastId) return fail(id, "BAD_REQUEST", "id must grow");
    this.lastId = id;

    if (!Object.hasOwn(READ_OPS, op)) return fail(id, "DENIED", LATER_OPS.has(op) ? "not enabled yet" : "unknown op");
    const args = READ_OPS[op as keyof typeof READ_OPS].safeParse(req.data.args ?? {});
    if (!args.success) return fail(id, "BAD_REQUEST", "invalid args");
    try {
      return encodeReply({ id, ok: true, result: await this.run(op as keyof typeof READ_OPS, args.data as { name?: string }) });
    } catch (e) {
      if (e instanceof ClamuxError && (e.code === "NOT_FOUND" || e.code === "TIMEOUT" || e.code === "BUSY")) {
        return fail(id, e.code, e.code === "NOT_FOUND" ? "no such session" : e.code.toLowerCase());
      }
      return fail(id, "INTERNAL", "internal error"); // never echo a local error message to the phone
    }
  }

  private async run(op: keyof typeof READ_OPS, args: { name?: string }): Promise<unknown> {
    const cx = this.cx;
    switch (op) {
      case "list":
        return cx.list().map(sessionView);
      case "groups":
        // `dir` (where new sessions of the group start) is what the app shows; args, account and agent stay local.
        return cx.groups().map((g) => ({ name: g.name, dir: g.dir ?? null, sessions: g.sessions }));
      case "get": {
        const s = cx.get(args.name as string);
        if (!s) throw new ClamuxError("NOT_FOUND", "no such session");
        return sessionView(s);
      }
      case "screen":
        // Asked of the host (exact); `peek` would read the screen file. Never `attach`: it resizes the real session.
        return { text: await cx.screen(args.name as string) };
      case "lastAnswer": {
        if (!cx.get(args.name as string)) throw new ClamuxError("NOT_FOUND", "no such session");
        return { text: cx.lastAnswer(args.name as string) };
      }
    }
  }
}
