// The doorbell listener against the real Firebase Emulator (RTDB + Auth, project demo-clamux) with clamux-back's
// database.rules.json; only the relay is fake. Skipped unless the emulator variables are set, so `npm test` never
// needs it. Run it from clamux-back (which starts and stops the emulator on its own ports, 9100/9199):
//   scripts/emu.sh exec 'cd <clamux worktree> && env -i PATH="$PATH" HOME="$(mktemp -d)" \
//     FIREBASE_DATABASE_EMULATOR_HOST="$FIREBASE_DATABASE_EMULATOR_HOST" \
//     FIREBASE_AUTH_EMULATOR_HOST="$FIREBASE_AUTH_EMULATOR_HOST" node --test test/remote-wake-emu.test.mjs'
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { after, test } from "node:test";

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const skip = !DB_HOST || !AUTH_HOST ? "Firebase Emulator not running (FIREBASE_*_EMULATOR_HOST unset)" : false;

const w = skip ? null : await import("../dist-test/remote.js");
const NS = "demo-clamux-default-rtdb";
const DB = `http://${DB_HOST}`;
const AUTH = `http://${AUTH_HOST}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

async function until(pred, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** What firebase-admin makes against the emulator: an unsigned custom token (the emulator does not check it). */
function customToken(instanceId, leaseExp) {
  const now = Math.floor(Date.now() / 1000);
  const sa = "firebase-adminsdk@demo-clamux.iam.gserviceaccount.com";
  return `${b64u({ alg: "none", typ: "JWT" })}.${b64u({
    iss: sa, sub: sa, aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
    iat: now, exp: now + 3600, uid: `i:${instanceId}`, claims: { kind: "instance", lease_exp: leaseExp },
  })}.`;
}

/** The relay's ring: written as the Admin SDK would (the emulator's "owner" bypasses the rules). */
async function ring(instanceId, n) {
  const r = await fetch(`${DB}/wake/${instanceId}.json?ns=${NS}`, {
    method: "PUT",
    headers: { authorization: "Bearer owner", "content-type": "application/json" },
    body: JSON.stringify({ n, t: { ".sv": "timestamp" } }),
  });
  assert.equal(r.status, 200);
}

let relay;
const state = { leaseExp: () => Date.now() + 15 * 60_000, calls: 0, polls: 0 };
const instanceId = crypto.randomUUID();
const runId = crypto.randomUUID();

if (!skip) {
  relay = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/firebase/token" && req.method === "POST") {
      state.calls++;
      const leaseExp = state.leaseExp();
      return res.end(JSON.stringify({ token: customToken(instanceId, leaseExp), leaseExp }));
    }
    if (req.url.startsWith("/v1/instances/me/wake")) {
      state.polls++;
      return res.end(JSON.stringify({ n: 0, rang: false }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((r) => relay.listen(0, "127.0.0.1", r));
}
after(() => relay?.close());

const firebase = {
  apiKey: "fake-api-key",
  rtdbUrl: DB,
  rtdbNamespace: NS,
  identityToolkitUrl: `${AUTH}/identitytoolkit.googleapis.com`,
  secureTokenUrl: `${AUTH}/securetoken.googleapis.com`,
  warnings: [],
};

test("emulator: rings arrive through the RTDB stream; an expired lease_exp gets a new token; lease loss closes", { skip }, async () => {
  await ring(instanceId, 2); // rang before the link started: the baseline
  // First token with lease_exp already past: the rules refuse the stream (401) -> a new custom token.
  let first = true;
  state.leaseExp = () => (first ? ((first = false), Date.now() - 1000) : Date.now() + 15 * 60_000);
  const lease = new AbortController();
  const rings = [];
  const logs = [];
  const l = w.startWakeListener({
    relayUrl: `http://127.0.0.1:${relay.address().port}`, instanceId, runId, firebase,
    getAccessToken: async () => "relay-access", lease: lease.signal,
    onRing: (n) => rings.push(n), onLog: (s) => logs.push(s),
    timing: { minRenewIntervalMs: 0, backoffBaseMs: 50, backoffMaxMs: 200, fallbackAfterMs: 60_000 },
  });
  try {
    await until(() => l.status().streaming, 10_000, "stream open");
    assert.equal(state.calls, 2, "the token with an expired lease_exp was replaced");
    assert.ok(logs.some((s) => /HTTP 401/.test(s)), logs.join("\n"));
    assert.equal(l.status().lastN, 2);
    const t0 = Date.now();
    await ring(instanceId, 3);
    await until(() => rings.length === 1, 5000, "ring 3");
    const latency = Date.now() - t0;
    await ring(instanceId, 4);
    await until(() => rings.length === 2, 5000, "ring 4");
    assert.deepEqual(rings, [3, 4]);
    console.log(`# ring latency through the emulator: ${latency} ms`);
    for (const s of logs) assert.ok(!/auth=|key=|eyJ/.test(s), "credentials in a log line");
  } finally {
    lease.abort();
    await l.done;
  }
  await ring(instanceId, 5);
  await sleep(300);
  assert.deepEqual(rings, [3, 4], "nothing after the lease was lost");
  assert.equal(state.polls, 0);
});

test("emulator: another instance's node is refused by the rules", { skip }, async () => {
  const other = crypto.randomUUID();
  const r = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: customToken(instanceId, Date.now() + 60_000), returnSecureToken: true }),
  });
  const { idToken } = await r.json();
  const s = await fetch(`${DB}/wake/${other}.json?ns=${NS}&auth=${encodeURIComponent(idToken)}`, { headers: { accept: "text/event-stream" } });
  assert.equal(s.status, 401);
  await s.body?.cancel();
});
