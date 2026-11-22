// The doorbell listener (src/remote/wake.ts, protocol v1 §3.2) against a fake relay, a fake Firebase Auth and a fake
// RTDB event stream, all on 127.0.0.1. Nothing reaches the network, and no clamux data dir is touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const w = await import("../dist-test/remote.js");

const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "clxw-") : "/tmp/clxw-");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (p) => `${p}-${crypto.randomBytes(12).toString("hex")}`;
const INSTANCE = crypto.randomUUID();
const RUN = crypto.randomUUID();
const API_KEY = "fake-api-key";

/** Every secret the fakes hand out; no log line or output may contain one. */
const secrets = new Set();
const remember = (s) => (secrets.add(s), s);

async function until(pred, ms = 5000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

// ---- the fakes (one server, routed by path) ----
const fake = {};
function resetFake() {
  Object.assign(fake, {
    access: remember(rand("at")),
    n: 3,
    tokenMode: "ok", // ok | no_lease | rate | down
    pollMode: "ok", // ok | fail | no_lease
    rtdbMode: "ok", // ok | down | 401 | redirect | html | silent
    expiresIn: "3600",
    customTokens: new Set(),
    idTokens: new Set(),
    refreshTokens: new Set(),
    tokenCalls: 0,
    signIns: 0,
    refreshes: 0,
    streamOpens: [], // timestamps
    polls: [],
    redirectHits: 0,
    streams: new Set(), // open SSE responses
    requestsAfter: null, // set to count requests after a moment
    log: [],
  });
}
resetFake();

const json = (res, status, obj, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(obj));
};
const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const putAll = (n) => ({ path: "/", data: n === null ? null : { n, t: Date.now() } });

const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const u = new URL(req.url, "http://x");
  fake.log.push(`${req.method} ${u.pathname}`);
  if (fake.requestsAfter !== null) fake.requestsAfter++;
  const bearer = req.headers.authorization === `Bearer ${fake.access}`;

  if (u.pathname === "/redirected") {
    fake.redirectHits++;
    return json(res, 200, {});
  }
  if (req.method === "POST" && u.pathname === "/v1/firebase/token") {
    fake.tokenCalls++;
    if (!bearer) return json(res, 401, { error: "unauthorized" });
    if (JSON.parse(body).runId !== RUN) return json(res, 400, { error: "invalid_body" });
    if (fake.tokenMode === "no_lease") return json(res, 409, { error: "no_lease" });
    if (fake.tokenMode === "rate") return json(res, 429, { error: "rate_limited" }, { "retry-after": "1" });
    if (fake.tokenMode === "down") return req.socket.destroy();
    const token = remember(rand("ct"));
    fake.customTokens.add(token);
    return json(res, 200, { token, leaseExp: Date.now() + 15 * 60_000 }, { "cache-control": "no-store" });
  }
  if (req.method === "POST" && u.pathname === "/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken") {
    fake.signIns++;
    const b = JSON.parse(body);
    if (u.searchParams.get("key") !== API_KEY || !fake.customTokens.has(b.token) || b.returnSecureToken !== true) {
      return json(res, 400, { error: { message: "INVALID_CUSTOM_TOKEN" } });
    }
    fake.customTokens.delete(b.token); // one use
    const idToken = remember(rand("id"));
    const refreshToken = remember(rand("rf"));
    fake.idTokens.add(idToken);
    fake.refreshTokens.add(refreshToken);
    return json(res, 200, { idToken, refreshToken, expiresIn: fake.expiresIn, localId: `i:${INSTANCE}` });
  }
  if (req.method === "POST" && u.pathname === "/securetoken.googleapis.com/v1/token") {
    fake.refreshes++;
    const p = new URLSearchParams(body);
    if (p.get("grant_type") !== "refresh_token" || !fake.refreshTokens.has(p.get("refresh_token"))) {
      return json(res, 400, { error: { message: "INVALID_REFRESH_TOKEN" } });
    }
    const id_token = remember(rand("id"));
    fake.idTokens.add(id_token);
    return json(res, 200, { id_token, refresh_token: p.get("refresh_token"), expires_in: fake.expiresIn });
  }
  if (req.method === "GET" && u.pathname === `/wake/${INSTANCE}.json`) {
    fake.streamOpens.push(Date.now());
    if (req.headers.accept !== "text/event-stream") return json(res, 400, { error: "accept" });
    if (fake.rtdbMode === "down") return req.socket.destroy();
    if (fake.rtdbMode === "redirect") {
      res.writeHead(307, { location: `http://127.0.0.1:${server.address().port}/redirected` });
      return res.end();
    }
    if (fake.rtdbMode === "html") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<html></html>");
    }
    if (fake.rtdbMode === "401" || !fake.idTokens.has(u.searchParams.get("auth"))) return json(res, 401, { error: "Permission denied" });
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    fake.streams.add(res);
    res.on("close", () => fake.streams.delete(res));
    if (fake.rtdbMode !== "silent") sse(res, "put", putAll(fake.n));
    else res.flushHeaders();
    return;
  }
  if (req.method === "GET" && u.pathname === "/v1/instances/me/wake") {
    fake.polls.push({ at: Date.now(), since: u.searchParams.get("since") });
    if (!bearer) return json(res, 401, { error: "unauthorized" });
    if (u.searchParams.get("run") !== RUN) return json(res, 400, { error: "invalid_query" });
    if (fake.pollMode === "fail") return json(res, 503, { error: "unavailable" });
    if (fake.pollMode === "no_lease") return json(res, 409, { error: "no_lease" });
    const since = u.searchParams.has("since") ? Number(u.searchParams.get("since")) : 0;
    return json(res, 200, { n: fake.n, rang: fake.n > since });
  }
  json(res, 404, { error: "not_found" });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const firebase = {
  apiKey: API_KEY,
  rtdbUrl: base,
  identityToolkitUrl: `${base}/identitytoolkit.googleapis.com`,
  secureTokenUrl: `${base}/securetoken.googleapis.com`,
  warnings: [],
};

/** Pushes an event to every open stream. */
const push = (event, data) => {
  for (const s of fake.streams) sse(s, event, data);
};
const pushRaw = (text) => {
  for (const s of fake.streams) s.write(text);
};

const FAST = {
  httpTimeoutMs: 2000,
  connectTimeoutMs: 1000,
  idleTimeoutMs: 3000,
  renewMarginMs: 1000,
  minRenewIntervalMs: 0,
  fallbackAfterMs: 60_000,
  pollIntervalMs: 100,
  pollMaxMs: 400,
  backoffBaseMs: 50,
  backoffMaxMs: 400,
  stableAfterMs: 60_000,
  noLeaseRetryMs: 200,
};

const running = [];
function start(extra = {}) {
  const lease = new AbortController();
  const rings = [];
  const logs = [];
  const events = { noLease: 0, fatal: [] };
  const l = w.startWakeListener({
    relayUrl: base,
    instanceId: INSTANCE,
    runId: RUN,
    firebase,
    getAccessToken: async () => fake.access,
    lease: lease.signal,
    onRing: (n) => rings.push(n),
    onLog: (line) => logs.push(line),
    onNoLease: () => events.noLease++,
    onFatal: (e) => events.fatal.push(e),
    ...extra,
    timing: { ...FAST, ...extra.timing },
  });
  const h = { l, lease, rings, logs, events };
  running.push(h);
  return h;
}

function assertNoSecrets(text) {
  for (const s of secrets) assert.ok(!text.includes(s), "a token leaked into the output");
  assert.ok(!/auth=|key=/.test(text), "a URL with credentials leaked into the output");
}

beforeEach(async () => {
  for (const h of running.splice(0)) {
    h.lease.abort();
    await h.l.done;
  }
  for (const s of fake.streams) s.destroy();
  resetFake();
});

after(async () => {
  for (const h of running.splice(0)) {
    h.lease.abort();
    await h.l.done;
  }
  server.closeAllConnections();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("SSE parsing", () => {
  test("CRLF, CR, LF, chunk splits, comments and multi-line data", () => {
    const p = new w.SseParser();
    const got = [];
    for (const c of ["event: put\r", "\ndata: {\"a\":\r\ndata: 1}\r\n\r", "\n:comment\n", "event:keep-alive\rdata:null\r\r", "event: x\n\n"]) {
      got.push(...p.feed(c));
    }
    assert.deepEqual(got, [
      { event: "put", data: "{\"a\":\n1}" },
      { event: "keep-alive", data: "null" },
      { event: "x", data: "" },
    ]);
  });

  test("an oversized event throws (the stream is dropped, not the process)", () => {
    const p = new w.SseParser();
    assert.throws(() => p.feed(`data: ${"x".repeat(70 * 1024)}`));
    const q = new w.SseParser();
    assert.throws(() => {
      for (let i = 0; i < 100; i++) q.feed(`data: ${"y".repeat(1024)}\n`);
    });
  });

  test("counterOf reads put/patch payloads and rejects malformed ones", () => {
    assert.equal(w.counterOf("put", JSON.stringify(putAll(7))), 7);
    assert.equal(w.counterOf("put", JSON.stringify(putAll(null))), 0);
    assert.equal(w.counterOf("put", JSON.stringify({ path: "/n", data: 9 })), 9);
    assert.equal(w.counterOf("patch", JSON.stringify({ path: "/", data: { n: 4 } })), 4);
    assert.equal(w.counterOf("put", JSON.stringify({ path: "/t", data: 1 })), undefined);
    assert.equal(w.counterOf("patch", JSON.stringify({ path: "/", data: { t: 1 } })), undefined);
    for (const bad of ["nope", "null", "[]", "{}", '{"path":"/","data":{"n":"5"}}', '{"path":"/","data":{"n":-1}}',
      '{"path":"/","data":{"n":1.5}}', '{"path":"/n","data":1e300}', '{"path":"/","data":7}']) {
      assert.throws(() => w.counterOf("put", bad), bad);
    }
  });
});

describe("config", () => {
  const file = path.join(tmp, "remote.json");
  const env = (e) => ({ CLAMUX_FIREBASE_API_KEY: "k", CLAMUX_FIREBASE_RTDB_URL: "https://x.firebaseio.com", ...e });

  test("https required off this machine; defaults to Google's Auth endpoints", () => {
    const c = w.loadFirebaseConfig(env({}), file);
    assert.equal(c.rtdbUrl, "https://x.firebaseio.com");
    assert.equal(c.identityToolkitUrl, "https://identitytoolkit.googleapis.com");
    assert.equal(c.secureTokenUrl, "https://securetoken.googleapis.com");
    assert.deepEqual(c.warnings, []);
    assert.throws(() => w.loadFirebaseConfig(env({ CLAMUX_FIREBASE_RTDB_URL: "http://x.firebaseio.com" }), file), /https/);
    assert.throws(() => w.loadFirebaseConfig(env({ CLAMUX_FIREBASE_IDENTITY_URL: "http://evil.example" }), file), /https/);
    assert.throws(() => w.loadFirebaseConfig(env({ CLAMUX_FIREBASE_RTDB_URL: "https://x.firebaseio.com/?auth=1" }), file), /query/);
    const local = w.loadFirebaseConfig(env({ CLAMUX_FIREBASE_RTDB_URL: "http://127.0.0.1:9100", CLAMUX_FIREBASE_RTDB_NS: "demo-clamux-default-rtdb",
      CLAMUX_FIREBASE_IDENTITY_URL: "http://127.0.0.1:9199/identitytoolkit.googleapis.com" }), file);
    assert.equal(local.rtdbNamespace, "demo-clamux-default-rtdb");
    assert.equal(local.warnings.length, 1);
  });

  test("missing or malformed values are NOT_CONFIGURED", () => {
    assert.throws(() => w.loadFirebaseConfig({}, file), (e) => e.code === "NOT_CONFIGURED");
    assert.throws(() => w.loadFirebaseConfig(env({ CLAMUX_FIREBASE_API_KEY: "a&b=c" }), file), (e) => e.code === "NOT_CONFIGURED");
    assert.throws(() => w.loadFirebaseConfig(env({ CLAMUX_FIREBASE_RTDB_NS: "x&auth=y" }), file), (e) => e.code === "NOT_CONFIGURED");
  });

  test("bad ids are refused before anything is sent", () => {
    const lease = new AbortController();
    assert.throws(() => w.startWakeListener({ relayUrl: base, instanceId: "../x", runId: RUN, firebase, getAccessToken: async () => "",
      lease: lease.signal, onRing() {} }), (e) => e.code === "INVALID");
    assert.equal(fake.log.length, 0);
  });
});

describe("listener", () => {
  test("the first put is the baseline; each larger n is one ring", async () => {
    const h = start();
    await until(() => h.l.status().streaming, 3000, "stream");
    assert.equal(h.l.status().lastN, 3);
    assert.deepEqual(h.rings, []);
    push("put", putAll(4));
    push("patch", { path: "/", data: { n: 5, t: Date.now() } });
    push("put", putAll(5)); // same value again: no ring
    push("put", { path: "/n", data: 6 });
    push("put", { path: "/t", data: Date.now() });
    push("keep-alive", null);
    await until(() => h.rings.length === 3, 3000, "rings");
    await sleep(100);
    assert.deepEqual(h.rings, [4, 5, 6]);
    assert.equal(fake.tokenCalls, 1);
    assert.equal(fake.streamOpens.length, 1);
    assertNoSecrets(h.logs.join("\n"));
  });

  test("malformed events are skipped without dropping the stream", async () => {
    const h = start();
    await until(() => h.l.status().streaming, 3000, "stream");
    pushRaw("event: put\ndata: {not json\n\n");
    pushRaw("event: put\ndata: {\"path\":\"/\",\"data\":{\"n\":\"9\"}}\n\n");
    pushRaw("event: patch\ndata: [1,2]\n\n");
    pushRaw("event: weird\ndata: whatever\n\n");
    pushRaw("data: no event name\n\n");
    pushRaw("garbage line without colon\n\n");
    push("put", putAll(4));
    await until(() => h.rings.length === 1, 3000, "ring");
    assert.deepEqual(h.rings, [4]);
    assert.equal(fake.streamOpens.length, 1, "the stream was not reopened");
    assert.ok(h.logs.some((l) => /malformed put/.test(l)));
    assertNoSecrets(h.logs.join("\n"));
  });

  test("a live stream framed with CRLF (and CR alone), split mid-terminator across chunks, still rings and survives a bad event", async () => {
    const h = start();
    await until(() => h.l.status().streaming, 3000, "stream");
    const ev = (n) => `event: put\r\ndata: ${JSON.stringify(putAll(n))}\r\n\r\n`;
    // One event cut in the middle of "\r\n" and again between the blank line's CR and LF.
    const first = ev(5);
    pushRaw(first.slice(0, first.indexOf("\r\n") + 1));
    await sleep(30);
    pushRaw(first.slice(first.indexOf("\r\n") + 1, first.length - 1));
    await sleep(30);
    pushRaw(first.slice(first.length - 1));
    await until(() => h.rings.length === 1 || h.logs.some((l) => /doorbell at 5/.test(l)), 3000, "the first value");
    // A broken event in CRLF framing, then a good one with bare CRs.
    pushRaw("event: put\r\ndata: {oops\r\n\r\n");
    pushRaw(`event: put\rdata: ${JSON.stringify(putAll(6))}\r\r`);
    await until(() => h.rings.includes(6), 3000, "ring 6");
    assert.equal(fake.streamOpens.length, 1, "the stream stayed open");
    assert.ok(h.logs.some((l) => /malformed put/.test(l)));
    assertNoSecrets(h.logs.join("\n"));
  });

  test("a throwing onRing does not stop the doorbell", async () => {
    const h = start({ onRing: () => { throw new Error("boom"); } });
    await until(() => h.l.status().streaming, 3000, "stream");
    push("put", putAll(4));
    push("put", putAll(5));
    await until(() => h.l.status().lastN === 5, 3000, "n=5");
    assert.equal(fake.streamOpens.length, 1);
  });

  test("auth_revoked and cancel get a new custom token; a ring missed meanwhile is seen on reopen", async () => {
    const h = start();
    await until(() => h.l.status().streaming, 3000, "stream");
    fake.n = 8; // rings while the stream is being renewed
    push("auth_revoked", "credential is no longer valid");
    await until(() => fake.tokenCalls === 2 && fake.streams.size === 1 && h.l.status().streaming, 3000, "renewal");
    await until(() => h.rings.length === 1, 3000, "missed ring");
    assert.deepEqual(h.rings, [8]);
    push("cancel", "Permission denied");
    await until(() => fake.tokenCalls === 3 && h.l.status().streaming, 3000, "renewal after cancel");
    assert.equal(fake.signIns, 3);
    assert.deepEqual(h.rings, [8]);
    assertNoSecrets(h.logs.join("\n"));
  });

  test("at most one new token per interval outside of drops", async () => {
    const h = start({ timing: { minRenewIntervalMs: 800 } });
    await until(() => h.l.status().streaming, 3000, "stream");
    const t0 = Date.now();
    push("auth_revoked", null);
    await until(() => fake.tokenCalls === 2, 3000, "second token");
    assert.ok(Date.now() - t0 >= 700, `renewed after ${Date.now() - t0} ms`);
    assert.ok(h.logs.some((l) => /next token allowed/.test(l)));
  });

  test("an ID token about to expire is replaced before it does", async () => {
    fake.expiresIn = "2"; // renewMarginMs is 1 s: renew after ~1 s
    const h = start();
    await until(() => fake.tokenCalls >= 2 && h.l.status().streaming, 4000, "renewal before expiry");
    assert.ok(h.logs.some((l) => /token expiring/.test(l)));
    assert.equal(fake.refreshes, 0);
  });

  test("a dropped connection reconnects with backoff and reuses the ID token", async () => {
    const h = start();
    await until(() => h.l.status().streaming, 3000, "stream");
    fake.rtdbMode = "down";
    for (const s of fake.streams) s.destroy();
    await until(() => fake.streamOpens.length >= 6, 5000, "reconnections");
    fake.rtdbMode = "ok";
    await until(() => h.l.status().streaming, 3000, "back");
    assert.equal(fake.tokenCalls, 1, "no new custom token for a drop while the ID token is good");
    const gaps = fake.streamOpens.slice(1, 6).map((t, i) => t - fake.streamOpens[i]);
    // jittered exponential: 50..400 ms; later gaps are on average larger than the first ones
    assert.ok(gaps[3] + gaps[4] > gaps[0] + gaps[1], `gaps ${gaps}`);
    assertNoSecrets(h.logs.join("\n"));
  });

  test("a drop with an ID token near expiry renews it through the Secure Token API", async () => {
    // 1 s token, renewed 600 ms early: the stream drops at once and stays down past the 400 ms mark, so the
    // reconnection finds a token too close to expiry (but a lease_exp still far away) and refreshes it.
    fake.expiresIn = "1";
    const h = start({ timing: { renewMarginMs: 600 } });
    await until(() => h.l.status().streaming, 3000, "stream");
    fake.rtdbMode = "down";
    fake.expiresIn = "3600"; // for the refreshed token
    for (const s of fake.streams) s.destroy();
    await until(() => fake.refreshes >= 1, 3000, "secure token refresh");
    fake.rtdbMode = "ok";
    await until(() => h.l.status().streaming, 3000, "stream with the refreshed token");
    assert.equal(fake.tokenCalls, 1, "no new custom token");
  });

  test("a silent stream is detected as dead", async () => {
    fake.rtdbMode = "silent";
    const h = start({ timing: { idleTimeoutMs: 200 } });
    await until(() => fake.streamOpens.length >= 3, 3000, "reconnections after idle");
    assert.ok(h.logs.some((l) => /connection lost/.test(l)));
  });

  test("redirects are never followed; a non-SSE answer is a drop", async () => {
    fake.rtdbMode = "redirect";
    const h = start();
    await until(() => fake.streamOpens.length >= 2, 3000, "retries");
    assert.equal(fake.redirectHits, 0);
    fake.rtdbMode = "html";
    await until(() => h.logs.some((l) => /not an event stream/.test(l)), 3000, "html refused");
    assert.equal(h.l.status().streaming, false);
  });

  test("without the stream for long enough, it polls the relay until the stream is back", async () => {
    fake.rtdbMode = "down";
    const h = start({ timing: { fallbackAfterMs: 300 } });
    await until(() => fake.polls.length >= 1, 3000, "first poll");
    assert.equal(h.l.status().polling, true);
    assert.equal(fake.polls[0].since, null, "no baseline yet");
    await until(() => fake.polls.length >= 2, 3000, "second poll");
    assert.equal(fake.polls[1].since, "3");
    fake.n = 4;
    await until(() => h.rings.length === 1, 3000, "ring by polling");
    assert.deepEqual(h.rings, [4]);
    fake.rtdbMode = "ok";
    await until(() => h.l.status().streaming, 3000, "stream back");
    const polls = fake.polls.length;
    await sleep(400);
    assert.ok(fake.polls.length <= polls + 1, "polling stopped");
    assert.equal(h.l.status().polling, false);
    assert.ok(h.logs.some((l) => /polling stopped/.test(l)));
  });

  test("polling backs off on failures and honors no_lease", async () => {
    fake.rtdbMode = "down";
    fake.pollMode = "fail";
    const h = start({ timing: { fallbackAfterMs: 100, noLeaseRetryMs: 500 } });
    await until(() => fake.polls.length >= 4, 4000, "failing polls");
    const gaps = fake.polls.slice(1, 4).map((p, i) => p.at - fake.polls[i].at);
    // 100 ms interval doubled per failure (200, 400, then the 400 ceiling)
    assert.ok(gaps[0] >= 180 && gaps[1] >= 380 && gaps[2] >= 380, `gaps ${gaps}`);
    assert.ok(h.logs.some((l) => /polling failed \(HTTP 503 unavailable\)/.test(l)));
    fake.pollMode = "no_lease";
    const before = fake.polls.length;
    await until(() => h.events.noLease >= 1, 3000, "no_lease seen");
    await until(() => fake.polls.length >= before + 2, 3000, "next poll");
    const last = fake.polls.at(-1).at - fake.polls.at(-2).at;
    assert.ok(last >= 480, `waited ${last} ms after no_lease`);
  });

  test("no_lease on the token: tells the link and waits", async () => {
    fake.tokenMode = "no_lease";
    const h = start();
    await until(() => h.events.noLease >= 2, 3000, "no_lease twice");
    assert.ok(fake.tokenCalls <= 3, `${fake.tokenCalls} calls`);
    fake.tokenMode = "ok";
    await until(() => h.l.status().streaming, 3000, "stream after the lease is back");
  });

  test("429 from the relay honors Retry-After", async () => {
    fake.tokenMode = "rate";
    const h = start();
    await until(() => fake.tokenCalls === 1, 2000, "first call");
    await sleep(600);
    assert.equal(fake.tokenCalls, 1, "waited for Retry-After (1 s)");
    fake.tokenMode = "ok";
    await until(() => h.l.status().streaming, 3000, "stream");
  });

  test("losing the lease closes the stream, the polling and every timer", async () => {
    const h = start({ timing: { fallbackAfterMs: 50 } });
    await until(() => h.l.status().streaming, 3000, "stream");
    assert.equal(fake.streams.size, 1);
    h.lease.abort();
    await h.l.done;
    await until(() => fake.streams.size === 0, 2000, "server saw the stream close");
    fake.requestsAfter = 0;
    await sleep(500);
    assert.equal(fake.requestsAfter, 0, "nothing after the lease was lost");
    assert.equal(h.l.status().streaming, false);
  });

  test("lease lost while waiting for a token or polling also stops at once", async () => {
    fake.rtdbMode = "down";
    const h = start({ timing: { fallbackAfterMs: 50, minRenewIntervalMs: 60_000 } });
    await until(() => fake.polls.length >= 1, 3000, "polling");
    const t0 = Date.now();
    h.lease.abort();
    await h.l.done;
    assert.ok(Date.now() - t0 < 500);
    const already = new AbortController();
    already.abort();
    const l2 = w.startWakeListener({ relayUrl: base, instanceId: INSTANCE, runId: RUN, firebase, getAccessToken: async () => fake.access,
      lease: already.signal, onRing() {} });
    await l2.done;
  });

  test("a relay session that ended stops the listener (onFatal)", async () => {
    const h = start({ getAccessToken: async () => { throw new w.RemoteError("SESSION_ENDED", "ended"); } });
    await h.l.done;
    assert.equal(h.events.fatal.length >= 1, true);
    assert.equal(h.events.fatal[0].code, "SESSION_ENDED");
    assert.equal(fake.tokenCalls, 0);
  });
});

test("no token, ID token or credentialed URL reaches stdout or stderr", async () => {
  // A child process runs the listener with console logging, through a ring, a renewal, a drop and polling.
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const w = await import(${JSON.stringify(path.join(root, "dist-test/remote.js"))});
    const lease = new AbortController();
    process.stdin.on("data", () => lease.abort());
    const l = w.startWakeListener({
      relayUrl: process.env.BASE, instanceId: process.env.INSTANCE, runId: process.env.RUN,
      firebase: JSON.parse(process.env.FB), getAccessToken: async () => process.env.ACCESS, lease: lease.signal,
      onRing: (n) => console.log("ring", n), onLog: (s) => console.error(s), onNoLease: () => console.error("no lease"),
      timing: JSON.parse(process.env.TIMING),
    });
    await l.done;
    process.exit(0);
  `], {
    env: { PATH: process.env.PATH, HOME: tmp, BASE: base, INSTANCE, RUN, FB: JSON.stringify(firebase), ACCESS: fake.access,
      TIMING: JSON.stringify({ ...FAST, fallbackAfterMs: 200 }) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise((r) => child.on("exit", r));
  try {
  await until(() => /listening/.test(out), 5000, "child listening");
  push("put", putAll(4));
  await until(() => /ring 4/.test(out), 3000, "child ring");
  push("auth_revoked", null);
  await until(() => fake.tokenCalls === 2, 3000, "child renewal");
  fake.rtdbMode = "down";
  for (const s of fake.streams) s.destroy();
  await until(() => fake.polls.length >= 1, 5000, "child polling");
  fake.rtdbMode = "ok";
  await until(() => /polling stopped/.test(out), 5000, "child back");
  child.stdin.write("x");
  await exited;
  } catch (e) {
    child.kill("SIGKILL");
    throw new Error(`${e.message}; child output:\n${out}`);
  }
  assert.ok(out.length > 0);
  assertNoSecrets(out);
});
