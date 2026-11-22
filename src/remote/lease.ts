/**
 * The online lease (protocol v1 §3.2, ADR 0001 "Planos e instâncias simultâneas"): what makes this instance
 * "online" and lets it open the link. One `runId` (UUID v4) per link process; renewed with the same `runId`.
 */
import { RemoteError } from "./errors.js";
import { RelayHttpError, relayCall } from "./relay.js";

export interface Lease {
  runId: string;
  expiresAt: string;
  renewAfterSeconds: number;
}

/** Why the relay would not give us the lease, in words for the user, plus what the link should do. */
export class LeaseError extends RemoteError {
  constructor(
    readonly reason: "held_by_other_run" | "takeover_limit" | "run_blocked" | "instance_limit" | "no_lease" | "plan_changed" | "no_entitlement" | "other",
    message: string,
    /** For instance_limit: retry later (the link keeps waiting); everything else stops the link. */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super("REJECTED", message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const minutesAgo = (iso: unknown) => {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? null : Math.max(0, Math.round((Date.now() - t) / 60_000));
};
const when = (s: number | null) => (s === null ? "later" : s >= 3600 ? `in ${Math.ceil(s / 3600)} h` : `in ${Math.max(1, Math.ceil(s / 60))} min`);

/** Turns a lease refusal into a LeaseError; anything else is rethrown as it is. */
export function explainLeaseError(e: unknown): never {
  if (!(e instanceof RelayHttpError)) throw e;
  switch (e.errorCode) {
    case "held_by_other_run": {
      const ago = minutesAgo(e.body.renewedAt);
      throw new LeaseError(
        "held_by_other_run",
        `this instance is online somewhere else${ago === null ? "" : ` (seen ${ago} min ago)`}. If that computer is no ` +
          "longer in use, run `clamux remote link run --takeover`",
      );
    }
    case "takeover_limit":
      throw new LeaseError("takeover_limit", `today's limit of takeovers for this instance is used up; try again ${when(e.retryAfterSeconds)}`);
    case "run_blocked":
      throw new LeaseError("run_blocked", `this link was disconnected remotely from another computer; it can come back ${when(e.retryAfterSeconds)}`);
    case "instance_limit": {
      const online = Array.isArray(e.body.online) ? e.body.online.filter((x): x is string => typeof x === "string" && UUID.test(x)) : [];
      const limit = typeof e.body.limit === "number" ? e.body.limit : null;
      throw new LeaseError(
        "instance_limit",
        `your plan allows ${limit ?? "no more"} instances online at once and they are in use` +
          `${online.length ? ` (online: ${online.join(", ")})` : ""}; free one with \`clamux remote instances release\` ` +
          "or stop clamux there. Trying again in 5 min",
        300,
      );
    }
    case "no_entitlement": // protocol v1 §0.1: no subscription; wait (no hammering) and retry after a refresh
      throw new LeaseError("no_entitlement", "a subscription is needed for remote access: run `clamux remote subscribe`; trying again in 15 min", 900);
    case "plan_changed": // the caller refreshes the access token and tries once more
      throw new LeaseError("plan_changed", "the plan changed; the access token must be renewed");
    case "no_lease":
      throw new LeaseError("no_lease", "the relay has no lease for this link");
    default:
      throw e;
  }
}

function asLease(json: unknown, runId: string): Lease {
  const j = json as { runId?: unknown; expiresAt?: unknown; renewAfterSeconds?: unknown } | null;
  if (!j || j.runId !== runId || typeof j.expiresAt !== "string") throw new RemoteError("UNREACHABLE", "the relay sent an unexpected lease");
  const renew = typeof j.renewAfterSeconds === "number" && Number.isFinite(j.renewAfterSeconds) ? j.renewAfterSeconds : 300;
  return { runId, expiresAt: j.expiresAt, renewAfterSeconds: Math.min(300, Math.max(1, renew)) };
}

/** Acquires or renews (same `runId`); `takeover` assumes a lease held by another run (3 per day). */
export async function acquireLease(relayUrl: string, token: string, runId: string, takeover = false): Promise<Lease> {
  const path = takeover ? "/v1/instances/me/lease/takeover" : "/v1/instances/me/lease";
  try {
    return asLease((await relayCall(relayUrl, path, { method: "POST", body: { runId }, token })).json, runId);
  } catch (e) {
    return explainLeaseError(e);
  }
}

/** Releases our own lease (only this `runId`); idempotent. */
export async function releaseLease(relayUrl: string, token: string, runId: string): Promise<void> {
  await relayCall(relayUrl, "/v1/instances/me/lease", { method: "DELETE", body: { runId }, token, timeoutMs: 5_000 });
}
