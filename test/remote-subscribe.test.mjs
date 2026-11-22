// `clamux remote subscribe` against a fake relay (protocol v1 §0.2): Checkout + "processing" poll, already
// subscribed, 429/503, --no-browser, --manage (Portal), --plan. Temporary HOME; no browser is ever opened
// (CLAMUX_BROWSER=none); nothing reaches Stripe.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync("/tmp/clxs-");
process.env.HOME = tmp;
const internals = await import("../dist-test/remote.js");
const linkDir = path.join(tmp, ".clamux", "link");

const ACCESS = `at-${crypto.randomBytes(16).toString("hex")}`;
const REFRESH = `rt_${crypto.randomBytes(24).toString("base64url")}`;
const R = {
  checkout: [], polls: [], refreshes: 0, portal: 0, plan: [],
  checkoutAnswer: null, // e.g. [409, {error: "already_subscribed"}]
  pollScript: [], // answers for GET .../checkout/{id}, in order; the last repeats
  portalAnswer: null, planAnswer: null, url: "https://checkout.stripe.com/c/pay/cs_test_abc",
};
const json = (res, status, obj, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(obj === undefined ? "" : JSON.stringify(obj));
};
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/v1/auth/refresh") {
    R.refreshes++;
    return json(res, 200, { tokenType: "Bearer", accountId: "11111111-2222-4333-8444-555555555555", accessToken: ACCESS,
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshToken: REFRESH,
      refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  }
  if (req.headers.authorization !== `Bearer ${ACCESS}`) return json(res, 401, { error: "unauthorized" });
  const j = body ? JSON.parse(body) : {};
  if (req.method === "POST" && u.pathname === "/v1/billing/checkout") {
    R.checkout.push(j);
    if (R.checkoutAnswer) return json(res, ...R.checkoutAnswer);
    return json(res, 200, { sessionId: "cs_test_abc", url: R.url, expiresAt: new Date(Date.now() + 600_000).toISOString(), reused: false });
  }
  if (req.method === "GET" && u.pathname === "/v1/billing/checkout/cs_test_abc") {
    R.polls.push(Date.now());
    const a = R.pollScript.length > 1 ? R.pollScript.shift() : R.pollScript[0];
    return json(res, ...a);
  }
  if (req.method === "POST" && u.pathname === "/v1/billing/portal") {
    R.portal++;
    return json(res, ...(R.portalAnswer ?? [200, { url: "https://billing.stripe.com/p/session/test_123" }]));
  }
  if (req.method === "POST" && u.pathname === "/v1/billing/plan") {
    R.plan.push(j);
    return json(res, ...R.planAnswer);
  }
  json(res, 404, { error: "not_found" });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const relayUrl = `http://127.0.0.1:${server.address().port}`;
internals.loadOrCreateIdentity(linkDir);
internals.saveSession(linkDir, relayUrl, {
  accountId: "11111111-2222-4333-8444-555555555555", accessToken: ACCESS,
  accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshToken: REFRESH,
  refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
});

const ENV = {
  PATH: process.env.PATH, HOME: tmp, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8",
  CLAMUX_RELAY_URL: relayUrl, CLAMUX_GOOGLE_CLIENT_ID: "test-client", CLAMUX_BROWSER: "none", CLAMUX_TEST_SUBSCRIBE_POLL_MS: "1000",
};
const outputs = [];
function cli(args, ms = 30_000, env = ENV) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(root, "dist/cli.js"), "remote", "subscribe", ...args], { env });
    let out = "";
    let err = "";
    const t = setTimeout(() => p.kill("SIGKILL"), ms);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => (clearTimeout(t), outputs.push(out, err), resolve({ code, out, err })));
  });
}
const OPEN = [200, { status: "open", entitlement: { plan: null, until: null, grace: false } }];
const DONE = [200, { status: "complete", entitlement: { plan: "pro", until: "2026-12-21T00:00:00.000Z", grace: false } }];

describe("clamux remote subscribe", { timeout: 120_000 }, () => {
  after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    R.checkoutAnswer = null;
    R.portalAnswer = null;
    R.url = "https://checkout.stripe.com/c/pay/cs_test_abc";
  });

  test("checkout, then 'processing' until the relay sees the subscription, then a refresh and success", async () => {
    R.pollScript = [OPEN, OPEN, DONE];
    const [refreshes, polls] = [R.refreshes, R.polls.length];
    const r = await cli(["pro"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(R.checkout.at(-1), { plan: "pro" });
    assert.match(r.out, /Opening your browser to subscribe \(plan pro\)\. If it does not open, visit:\n  https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_abc/);
    assert.match(r.out, /Waiting for the payment/);
    assert.match(r.out, /Subscription active: pro until 2026-12-21T00:00:00.000Z\. Remote access is on\./);
    assert.equal(R.polls.length - polls, 3);
    assert.equal(R.refreshes - refreshes, 1, "the new access token carries the plan");
  });

  test("--no-browser prints the address; the default plan is basic", async () => {
    R.pollScript = [DONE];
    const r = await cli(["--no-browser"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(R.checkout.at(-1), { plan: "basic" });
    assert.match(r.out, /Open this address in a browser to subscribe \(plan basic\):\n  https:\/\/checkout\.stripe\.com\//);
  });

  test("already subscribed: suggests --manage (and --plan), nothing opened", async () => {
    R.checkoutAnswer = [409, { error: "already_subscribed" }];
    const polls = R.polls.length;
    const r = await cli([]);
    assert.equal(r.code, 1);
    assert.match(r.err, /already has a subscription: .*clamux remote subscribe --manage.*--plan basic\|pro/);
    assert.equal(R.polls.length, polls);
    assert.ok(!/stripe\.com/.test(r.out));
  });

  test("429 on the status poll is respected (Retry-After); 503 is retried with backoff", async () => {
    R.pollScript = [[429, { error: "rate_limited" }, { "retry-after": "3" }], OPEN, [503, { error: "billing_unavailable" }], DONE];
    const polls = R.polls.length;
    const r = await cli([]);
    assert.equal(r.code, 0, r.err);
    const t = R.polls.slice(polls);
    assert.equal(t.length, 4);
    assert.ok(t[1] - t[0] >= 2900, `waited ${t[1] - t[0]} ms after the 429`);
  });

  test("503 on the checkout itself: a clear message, no polling", async () => {
    R.checkoutAnswer = [503, { error: "billing_unavailable" }];
    const polls = R.polls.length;
    const r = await cli([]);
    assert.equal(r.code, 1);
    assert.match(r.err, /billing is unavailable right now/);
    assert.equal(R.polls.length, polls);
  });

  test("an expired checkout link ends with a clear message", async () => {
    R.pollScript = [[200, { status: "expired", entitlement: { plan: null, until: null, grace: false } }]];
    const r = await cli([]);
    assert.equal(r.code, 1);
    assert.match(r.out, /checkout link expired .*run `clamux remote subscribe` again/);
  });

  test("an address that is not Stripe's is never opened or printed", async () => {
    for (const bad of ["https://evil.example/pay", "http://checkout.stripe.com/x", "https://checkout.stripe.com.evil.example/x",
      "https://checkout.stripe.com:8443/x", "https://billing.stripe.com/p/x", "https://evil.stripe.com/x", "https://u@checkout.stripe.com/x"]) {
      R.url = bad;
      const r = await cli(["--no-browser"]);
      assert.equal(r.code, 1, bad);
      assert.match(r.err, /not Stripe's|invalid/);
      assert.ok(!r.out.includes(bad));
    }
  });

  test("--manage opens the Customer Portal; without a customer it says to subscribe", async () => {
    const r = await cli(["--manage", "--no-browser"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /manage your subscription \(card, invoices, cancellation\):\n  https:\/\/billing\.stripe\.com\/p\/session\/test_123/);
    assert.match(r.out, /personal and valid for a short time/);
    // With a browser: the personal link is not printed.
    const opened = await cli(["--manage"]);
    assert.equal(opened.code, 0, opened.err);
    assert.match(opened.out, /Opening the billing portal in your browser/);
    assert.ok(!/stripe\.com/.test(opened.out), "the portal link is not shown when the browser opens it");
    // Only billing.stripe.com for the portal.
    R.portalAnswer = [200, { url: "https://checkout.stripe.com/p/session/x" }];
    assert.equal((await cli(["--manage", "--no-browser"])).code, 1);
    R.portalAnswer = [409, { error: "no_customer" }];
    const n = await cli(["--manage"]);
    assert.equal(n.code, 1);
    assert.match(n.err, /no subscription yet: run `clamux remote subscribe`/);
  });

  test("--plan: upgraded (refresh), scheduled (date), payment_failed (card), bad plan", async () => {
    R.planAnswer = [200, { status: "upgraded", plan: "pro" }];
    const refreshes = R.refreshes;
    const up = await cli(["--plan", "pro"]);
    assert.equal(up.code, 0, up.err);
    assert.match(up.out, /Plan changed to pro now/);
    assert.equal(R.refreshes - refreshes, 1);
    assert.deepEqual(R.plan.at(-1), { plan: "pro" });
    R.planAnswer = [200, { status: "scheduled", plan: "basic", effectiveAt: "2026-12-21T00:00:00.000Z" }];
    assert.match((await cli(["--plan", "basic"])).out, /changes to basic on 2026-12-21T00:00:00.000Z/);
    R.planAnswer = [402, { error: "payment_failed" }];
    const pf = await cli(["--plan", "pro"]);
    assert.equal(pf.code, 1);
    assert.match(pf.err, /card was declined: the plan did not change\. Update it with `clamux remote subscribe --manage`/);
    const bad = await cli(["--plan", "gold"]);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /usage: clamux remote subscribe --plan basic\|pro/);
    assert.equal((await cli(["gold"])).code, 1);
  });

  test("an invalid CLAMUX_TEST_SUBSCRIBE_POLL_MS falls back to the default 1.5 s", async () => {
    for (const v of ["abc", "-5", "0", "Infinity"]) {
      R.pollScript = [OPEN, DONE];
      const polls = R.polls.length;
      const r = await cli([], 30_000, { ...ENV, CLAMUX_TEST_SUBSCRIBE_POLL_MS: v });
      assert.equal(r.code, 0, r.err);
      const t = R.polls.slice(polls);
      assert.ok(t[1] - t[0] >= 1400, `${v}: waited ${t[1] - t[0]} ms`);
    }
  });

  test("no token in anything printed", () => {
    const all = outputs.join("\n");
    assert.ok(!all.includes(ACCESS) && !all.includes(REFRESH));
  });
});
