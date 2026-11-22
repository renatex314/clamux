// `clamux remote account delete` (protocol v1 §0.3: a single-use challenge from the relay, in the nonce of a new
// Google sign-in) against a fake Google and a fake relay on 127.0.0.1, in a temporary HOME. The point of most tests:
// nothing local is deleted unless the relay confirms.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as pty from "node-pty";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/cli.js");
const tmp = fs.mkdtempSync("/tmp/clxa-");
process.env.HOME = tmp;
const internals = await import("../dist-test/remote.js");
const linkDir = path.join(tmp, ".clamux", "link");
const b64u = (b) => Buffer.from(b).toString("base64url");
const sha256 = (...parts) => {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ACCOUNT = "11111111-2222-4333-8444-555555555555";
const ACCESS = `at-${crypto.randomBytes(16).toString("hex")}`;
const REFRESH = `rt_${crypto.randomBytes(24).toString("base64url")}`;
const secrets = new Set([ACCESS, REFRESH]);

async function until(pred, ms = 8000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const within = (p, ms, what) =>
  Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms).unref())]);

function listen(handler) {
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    handler(req, res, body);
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, url: `http://127.0.0.1:${server.address().port}` })));
}
const send = (res, status, obj) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(obj === undefined ? "" : JSON.stringify(obj));
};

// ---- fake Google: `authTime` controls the ID token's auth_time claim ----
const google = { authTime: "fresh", email: "user@example.com", authorize: [], codes: new Map() };
const googleServer = await listen((req, res, body) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "GET" && u.pathname === "/authorize") {
    const p = Object.fromEntries(u.searchParams);
    google.authorize.push(p);
    const code = `code-${crypto.randomBytes(12).toString("hex")}`;
    secrets.add(code);
    google.codes.set(code, { challenge: p.code_challenge, nonce: p.nonce, redirectUri: p.redirect_uri });
    const back = new URL(p.redirect_uri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", p.state);
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  if (req.method === "POST" && u.pathname === "/token") {
    const form = Object.fromEntries(new URLSearchParams(body));
    const c = google.codes.get(form.code);
    google.codes.delete(form.code);
    if (!c || b64u(sha256(form.code_verifier ?? "")) !== c.challenge) return send(res, 400, { error: "invalid_grant" });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: "g-1", email: google.email, nonce: c.nonce, iat: now };
    if (google.authTime === "fresh") claims.auth_time = now;
    else if (google.authTime === "old") claims.auth_time = now - 3600;
    else if (google.authTime === "future") claims.auth_time = now + 3600;
    const idToken = `${b64u(JSON.stringify({ alg: "none" }))}.${b64u(JSON.stringify(claims))}.${b64u(crypto.randomBytes(16))}`;
    secrets.add(idToken);
    return send(res, 200, { id_token: idToken });
  }
  send(res, 404, { error: "not_found" });
});

// ---- fake relay: the deletion routes (§0.3) and just enough lease for a running link ----
const relay = {
  mode: "ok", challengeMode: "ok", challengeTtlMs: 300_000, lieExpiresAt: false,
  deletes: [], challenges: [], lease: null,
  active: null, // {challenge, expiresAt, used}: one at a time, a new request replaces it
  consumed: new Set(),
};
const deletionNonce = (challenge) => b64u(sha256("clamux-relay/v1/delete-account", Buffer.from([0]), ACCOUNT, Buffer.from([0]), challenge));
const relayServer = await listen((req, res, body) => {
  let j = {};
  try {
    j = JSON.parse(body || "{}");
  } catch {
    return send(res, 400, { error: "invalid_body" });
  }
  const authed = req.headers.authorization === `Bearer ${ACCESS}`;
  if (req.method === "POST" && req.url === "/v1/accounts/me/deletion-challenge") {
    if (!authed) return send(res, 401, { error: "unauthorized" });
    if (relay.challengeMode === "503") return send(res, 503, { error: "unavailable" });
    if (relay.challengeMode === "401") return send(res, 401, { error: "unauthorized" });
    if (relay.challengeMode === "drop") return req.socket.destroy();
    const challenge = b64u(crypto.randomBytes(32));
    secrets.add(challenge);
    relay.challenges.push(challenge);
    relay.active = { challenge, expiresAt: Date.now() + relay.challengeTtlMs };
    // lieExpiresAt: the relay's clock says "already expired" while it still accepts the challenge (clocks differ).
    return send(res, 200, { challenge, expiresAt: relay.lieExpiresAt ? Date.now() - 60_000 : relay.active.expiresAt });
  }
  if (req.method === "DELETE" && req.url === "/v1/accounts/me") {
    relay.deletes.push(j);
    if (Object.keys(j).sort().join() !== "challenge,idToken") return send(res, 400, { error: "invalid_body" });
    // The challenge is checked and used up before anything else, like the real one.
    const a = relay.active;
    const valid = a && a.challenge === j.challenge && !relay.consumed.has(j.challenge) && a.expiresAt > Date.now();
    if (!valid) return send(res, 401, { error: "unauthorized" });
    relay.consumed.add(j.challenge);
    if (relay.mode === "drop") return req.socket.destroy();
    if (relay.mode === "503") return send(res, 503, { error: "unavailable" });
    // The relay registered the deletion (Stripe down) and will finish it by itself.
    if (relay.mode === "503-custom") return send(res, 503, relay.custom);
    if (relay.mode === "503-pending") return send(res, 503, { error: "unavailable", deletion: "pending", completesWithinMinutes: 60 });
    if (relay.mode === "401") return send(res, 401, { error: "unauthorized" });
    if (relay.mode === "no-confirm") return send(res, 200, { ok: true });
    const claims = JSON.parse(Buffer.from(j.idToken.split(".")[1], "base64url").toString());
    if (claims.nonce !== deletionNonce(j.challenge)) return send(res, 401, { error: "unauthorized" });
    // For an instance auth_time is required, within 5 minutes either way (an app's token may omit it; the clamux's must not).
    if (typeof claims.auth_time !== "number" || Math.abs(Date.now() / 1000 - claims.auth_time) > 300) return send(res, 401, { error: "unauthorized" });
    return send(res, 200, { deleted: true, subscriptionsCanceled: 1, refund: { amount: 1234, currency: "brl" } });
  }
  if (authed && req.method === "POST" && req.url === "/v1/instances/me/lease") {
    relay.lease = { runId: j.runId, expiresAt: new Date(Date.now() + 900_000).toISOString() };
    return send(res, 200, { ...relay.lease, ttlSeconds: 900, renewAfterSeconds: 300, renewed: false });
  }
  if (req.method === "DELETE" && req.url === "/v1/instances/me/lease") return send(res, 204);
  send(res, 404, { error: "not_found" });
});

const ENV = {
  PATH: process.env.PATH, HOME: tmp, USERPROFILE: tmp, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8",
  CLAMUX_BROWSER: "none", CLAMUX_RELAY_URL: relayServer.url, CLAMUX_GOOGLE_CLIENT_ID: "test-client",
  CLAMUX_GOOGLE_CLIENT_SECRET: "test-secret-not-real", CLAMUX_OAUTH_AUTH_URL: `${googleServer.url}/authorize`,
  CLAMUX_OAUTH_TOKEN_URL: `${googleServer.url}/token`, CLAMUX_TEST_EXIT_DELAY_MS: "1",
};
const outputs = [];
const clean = (o) => o.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");

/** Sets the link folder up as after `login` + `pair`: identity, tokens and one pinned phone. */
function setUpLocal() {
  fs.rmSync(path.join(tmp, ".clamux"), { recursive: true, force: true });
  internals.loadOrCreateIdentity(linkDir);
  internals.saveSession(linkDir, relayServer.url, {
    accountId: ACCOUNT, accessToken: ACCESS, accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    refreshToken: REFRESH, refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  }, "user@example.com");
  internals.savePinnedDevices(linkDir, [{ deviceId: crypto.randomUUID(), publicKey: crypto.randomBytes(32) }]);
}
const snapshot = () =>
  Object.fromEntries(fs.readdirSync(linkDir).sort().map((f) => [f, fs.statSync(path.join(linkDir, f)).isFile() ? fs.readFileSync(path.join(linkDir, f), "utf8") : "dir"]));

/** `clamux remote account delete` in a terminal; plays the person (typing) and the browser (the authorize link). */
function deleteInPty({ typed = "DELETE", args = [], browser = true, env = ENV, browserDelayMs = 0 } = {}) {
  const term = pty.spawn(process.execPath, [cli, "remote", "account", "delete", ...args], { env, cols: 1000, rows: 60, cwd: tmp });
  const h = { term, out: "", code: undefined, linkPlayed: false, typedDone: false };
  term.onData((d) => {
    h.out += d;
    const text = clean(h.out);
    if (!h.typedDone && /press Enter; anything else cancels: /.test(text)) {
      h.typedDone = true;
      term.write(`${typed}\r`);
    }
    const link = /^\s+(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)$/m.exec(text)?.[1];
    if (browser && link && !h.linkPlayed) {
      h.linkPlayed = true;
      void (async () => {
        if (browserDelayMs) await sleep(browserDelayMs);
        const back = (await fetch(link, { redirect: "manual" })).headers.get("location");
        if (back) await (await fetch(back)).text();
      })().catch(() => {});
    }
  });
  h.exited = new Promise((r) => term.onExit(({ exitCode }) => ((h.code = exitCode), outputs.push(h.out), r(exitCode))));
  setTimeout(() => term.kill(), 60_000).unref();
  return h;
}
function cli1(args, env = ENV) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, ...args], { env });
    let out = "";
    let err = "";
    const t = setTimeout(() => p.kill("SIGKILL"), 20_000);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => (clearTimeout(t), outputs.push(out, err), resolve({ code, out, err })));
  });
}

describe("clamux remote account delete", { timeout: 180_000 }, () => {
  let linkProc = null;
  after(async () => {
    linkProc?.kill("SIGKILL");
    googleServer.server.closeAllConnections();
    relayServer.server.closeAllConnections();
    googleServer.server.close();
    relayServer.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    relay.mode = "ok";
    relay.challengeMode = "ok";
    relay.challengeTtlMs = 300_000;
    relay.lieExpiresAt = false;
    relay.deletes.length = 0;
    relay.challenges.length = 0;
    relay.active = null;
    relay.consumed.clear();
    google.authTime = "fresh";
    google.authorize.length = 0;
    setUpLocal();
  });

  test("success: a fresh sign-in with its own nonce, the relay confirms, then the link stops and the folder goes", async () => {
    // A running link, as a real user would have.
    linkProc = spawn(process.execPath, [cli, "remote", "link", "run"], { env: ENV, stdio: "ignore" });
    const linkExit = new Promise((r) => linkProc.on("close", r));
    await until(async () => /link: running/.test((await cli1(["remote", "link", "status"])).out), 10_000, "the link to run");
    const h = deleteInPty();
    assert.equal(await within(h.exited, 40_000, "the command to end"), 0, h.out);
    const out = clean(h.out);
    assert.match(out, /Account deleted\. 1 subscription canceled; refund of 12\.34 BRL to your card\./);
    assert.match(out, /The link was stopped\./);
    assert.match(out, /This computer's remote identity was deleted/);
    // What was asked of Google: a new sign-in, with the deletion's nonce: it holds the relay's challenge.
    const auth = google.authorize.at(-1);
    assert.equal(auth.prompt, "login");
    assert.equal(auth.max_age, "0");
    assert.equal(relay.challenges.length, 1);
    assert.equal(auth.nonce, deletionNonce(relay.challenges[0]));
    assert.equal(relay.deletes.length, 1);
    assert.deepEqual(Object.keys(relay.deletes[0]).sort(), ["challenge", "idToken"]);
    assert.equal(relay.deletes[0].challenge, relay.challenges[0]);
    assert.equal(fs.existsSync(linkDir), false, "the link folder (identity, key, phones, login) is gone");
    assert.notEqual(await within(linkExit, 10_000, "the link to exit"), undefined);
    linkProc = null;
  });

  test("the explanation says what is deleted and the word to type", async () => {
    const h = deleteInPty({ typed: "nope", browser: false });
    await within(h.exited, 20_000, "the command to end");
    const out = clean(h.out);
    assert.match(out, /permanently deletes your clamux remote account \(user@example\.com\)/);
    assert.match(out, /every computer and phone you registered/);
    assert.match(out, /canceled now and the unused part of the period is refunded/);
    assert.match(out, /type DELETE \(capitals\)/);
  });

  test("anything but DELETE cancels: no sign-in is asked, the relay is not called, nothing changes", async () => {
    const before = snapshot();
    for (const typed of ["", "delete", "yes", "DELETE please", "user@example.com"]) {
      const h = deleteInPty({ typed });
      assert.equal(await within(h.exited, 20_000, "the command to end"), 1, typed);
      assert.match(clean(h.out), /Nothing was deleted\./);
    }
    assert.equal(google.authorize.length, 0);
    assert.equal(relay.deletes.length, 0);
    assert.deepEqual(snapshot(), before);
  });

  test("503 (Stripe down): says so, nothing is deleted locally, and a retry works", async () => {
    const before = snapshot();
    relay.mode = "503";
    const h = deleteInPty();
    assert.equal(await within(h.exited, 40_000, "the command to end"), 1);
    assert.match(clean(h.out), /Stripe did not answer\. Nothing was deleted; try again/);
    assert.equal(relay.deletes.length, 1);
    assert.deepEqual(snapshot(), before);
    // The challenge is single use: the relay used it up, so the retry asks for another.
    const first = relay.challenges[0];
    relay.mode = "ok";
    const again = deleteInPty();
    assert.equal(await within(again.exited, 40_000, "the retry to end"), 0, again.out);
    assert.equal(relay.challenges.length, 2);
    assert.notEqual(relay.challenges[1], first);
    assert.equal(relay.deletes.at(-1).challenge, relay.challenges[1]);
    assert.equal(relay.consumed.has(first), true);
    assert.equal(fs.existsSync(linkDir), false);
  });

  test("no answer from the relay: nothing is deleted locally", async () => {
    const before = snapshot();
    relay.mode = "drop";
    const h = deleteInPty();
    assert.equal(await within(h.exited, 40_000, "the command to end"), 1);
    assert.match(clean(h.out), /no answer from the relay\. Nothing was deleted on this computer/);
    assert.deepEqual(snapshot(), before);
    // And with nothing listening at all.
    const dead = await listen(() => {});
    const url = dead.url;
    dead.server.close();
    internals.saveSession(linkDir, url, {
      accountId: ACCOUNT, accessToken: ACCESS, accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      refreshToken: REFRESH, refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }, "user@example.com");
    const before2 = snapshot();
    const signIns = google.authorize.length;
    const term = pty.spawn(process.execPath, [cli, "remote", "account", "delete"], { env: { ...ENV, CLAMUX_RELAY_URL: url }, cols: 1000, rows: 60, cwd: tmp });
    let out = "";
    let played = false;
    let typed = false;
    term.onData((d) => {
      out += d;
      const text = clean(out);
      if (!typed && /anything else cancels: /.test(text)) (typed = true), term.write("DELETE\r");
      const link = /^\s+(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)$/m.exec(text)?.[1];
      if (link && !played) {
        played = true;
        void (async () => {
          const back = (await fetch(link, { redirect: "manual" })).headers.get("location");
          if (back) await (await fetch(back)).text();
        })().catch(() => {});
      }
    });
    const code = await within(new Promise((r) => term.onExit(({ exitCode }) => r(exitCode))), 40_000, "the command to end");
    outputs.push(out);
    assert.equal(code, 1);
    assert.match(clean(out), /no answer from the relay\. Nothing was deleted/);
    assert.equal(google.authorize.length, signIns, "no sign-in is asked when the challenge cannot be had");
    assert.deepEqual(snapshot(), before2);
  });

  test("an auth_time that is missing, or more than 5 minutes off in either direction, is refused before anything is sent", async () => {
    const before = snapshot();
    for (const authTime of ["old", "future", "none"]) {
      google.authTime = authTime;
      const h = deleteInPty();
      assert.equal(await within(h.exited, 40_000, "the command to end"), 1, authTime);
      assert.match(clean(h.out), authTime === "old" ? /older sign-in instead of asking you again/ : authTime === "none" ? /no auth_time in the ID token/ : /more than 5 minutes ahead of this computer's clock/);
      assert.match(clean(h.out), /Nothing was deleted/);
    }
    assert.equal(relay.deletes.length, 0, "such a token never reaches the relay");
    assert.deepEqual(snapshot(), before);
  });

  test("the challenge cannot be had (503, 401, no answer): nothing is deleted and Google is not asked", async () => {
    const before = snapshot();
    for (const [mode, re] of [["503", /would not start the deletion \(503\)/], ["401", /does not accept this login any more.*--local-only/], ["drop", /no answer from the relay\. Nothing was deleted/]]) {
      relay.challengeMode = mode;
      const h = deleteInPty();
      assert.equal(await within(h.exited, 40_000, "the command to end"), 1, mode);
      assert.match(clean(h.out), re, mode);
    }
    assert.equal(google.authorize.length, 0);
    assert.equal(relay.deletes.length, 0);
    assert.deepEqual(snapshot(), before);
  });

  test("the 5 minutes of the challenge are measured on this computer's clock from when it arrived, not by the relay's expiresAt", async () => {
    const before = snapshot();
    // A sign-in slower than the window (shortened for the test): nothing is sent.
    const slowEnv = { ...ENV, CLAMUX_TEST_DELETE_CHALLENGE_MS: "500" };
    const h = deleteInPty({ env: slowEnv, browserDelayMs: 1500 });
    assert.equal(await within(h.exited, 40_000, "the command to end"), 1);
    assert.match(clean(h.out), /took longer than the 5 minutes/);
    assert.equal(relay.deletes.length, 0);
    assert.deepEqual(snapshot(), before);
    // The relay's expiresAt is in the past (its clock differs) but the challenge is good: the local clock decides.
    relay.lieExpiresAt = true;
    const ok = deleteInPty();
    assert.equal(await within(ok.exited, 40_000, "the command to end"), 0, ok.out);
    assert.equal(relay.deletes.length, 1);
    // The relay itself refuses a challenge that was never issued or is already used.
    const ask = (challenge) => fetch(`${relayServer.url}/v1/accounts/me`, {
      method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: "x.e30.y", challenge }),
    }).then((r) => r.status);
    assert.equal(await ask(b64u(crypto.randomBytes(32))), 401);
    assert.equal(await ask(relay.challenges.at(-1)), 401, "used up");
  });

  test("503 with deletion: pending (the relay registered it): says so, does not ask to repeat, and erases this computer", async () => {
    relay.mode = "503-pending";
    const h = deleteInPty();
    assert.equal(await within(h.exited, 40_000, "the command to end"), 0, h.out);
    const out = clean(h.out);
    assert.match(out, /The deletion was registered and finishes by itself within 1 hour \(the subscription is canceled/);
    assert.ok(!/few minutes/.test(out));
    assert.match(out, /you do not need to repeat it/);
    assert.ok(!/Nothing was deleted/.test(out), "it must not claim nothing was deleted");
    assert.match(out, /This computer's remote identity was deleted/);
    assert.equal(relay.deletes.length, 1);
    assert.equal(fs.existsSync(linkDir), false);
  });

  test("the time the relay announces (completesWithinMinutes) is respected; nonsense falls back to 1 hour", async () => {
    assert.equal(internals.withinText(60), "within 1 hour");
    assert.equal(internals.withinText(120), "within 2 hours");
    assert.equal(internals.withinText(90), "within 90 minutes");
    assert.equal(internals.withinText(1), "within 1 minute");
    for (const bad of [undefined, null, 0, -5, 1.5, 1441, "60", NaN, Infinity, {}]) assert.equal(internals.withinText(bad), "within 1 hour", String(bad));
    relay.mode = "503-custom";
    relay.custom = { error: "unavailable", deletion: "pending", completesWithinMinutes: 90 };
    const h = deleteInPty();
    assert.equal(await within(h.exited, 40_000, "the command to end"), 0, h.out);
    assert.match(clean(h.out), /finishes by itself within 90 minutes/);
    assert.equal(fs.existsSync(linkDir), false);
  });

  test("503 without that field (Stripe down, nothing registered): nothing is deleted anywhere, and it says so", async () => {
    const before = snapshot();
    for (const body of [{ error: "unavailable" }, { error: "unavailable", deletion: "done" }, { error: "unavailable", deletion: ["pending"] }]) {
      relay.mode = "503-custom";
      relay.custom = body;
      const h = deleteInPty();
      assert.equal(await within(h.exited, 40_000, "the command to end"), 1, JSON.stringify(body));
      assert.match(clean(h.out), /Stripe did not answer\. Nothing was deleted; try again/);
      assert.deepEqual(snapshot(), before);
    }
  });

  test("a different Google account than the logged-in one is refused", async () => {
    const before = snapshot();
    google.email = "someone.else@example.com";
    try {
      const h = deleteInPty();
      assert.equal(await within(h.exited, 40_000, "the command to end"), 1);
      assert.match(clean(h.out), /different Google account/);
      assert.equal(relay.deletes.length, 0);
      assert.deepEqual(snapshot(), before);
    } finally {
      google.email = "user@example.com";
    }
  });

  test("the relay refusing the confirmation (401: old token, other account, already deleted) keeps everything", async () => {
    const before = snapshot();
    relay.mode = "401";
    const h = deleteInPty();
    assert.equal(await within(h.exited, 40_000, "the command to end"), 1);
    assert.match(clean(h.out), /the relay refused the confirmation .* Nothing was deleted here/);
    assert.match(clean(h.out), /`clamux remote account delete --local-only` cleans up this computer/);
    assert.deepEqual(snapshot(), before);
  });

  test("a 200 that is not a confirmation (no deleted: true) keeps everything", async () => {
    const before = snapshot();
    relay.mode = "no-confirm";
    const h = deleteInPty();
    assert.equal(await within(h.exited, 40_000, "the command to end"), 1);
    assert.match(clean(h.out), /answer was not a confirmation/);
    assert.deepEqual(snapshot(), before);
  });

  test("refused inside a clamux session or Claude Code (CLAMUX_NAME, CLAUDECODE), also with --local-only; nothing is asked or changed", async () => {
    const before = snapshot();
    for (const extra of [{ CLAMUX_NAME: "some-session" }, { CLAUDECODE: "1" }]) {
      for (const args of [[], ["--local-only"]]) {
        const h = deleteInPty({ browser: false, args, env: { ...ENV, ...extra } });
        assert.equal(await within(h.exited, 20_000, "the command to end"), 1, JSON.stringify([extra, args]));
        assert.match(clean(h.out), /does not run inside a clamux session or Claude Code/);
        assert.ok(!/type DELETE/.test(clean(h.out)), "no confirmation is even offered");
      }
    }
    assert.equal(google.authorize.length + relay.challenges.length + relay.deletes.length, 0);
    assert.deepEqual(snapshot(), before);
  });

  test("--local-only: erases only this computer (typed DELETE; no sign-in, no relay call), works without a login", async () => {
    const cancel = deleteInPty({ typed: "no", args: ["--local-only"], browser: false });
    assert.equal(await within(cancel.exited, 20_000, "the command to end"), 1);
    assert.match(clean(cancel.out), /does NOT delete your account on the relay or cancel your subscription/);
    assert.equal(fs.existsSync(linkDir), true, "cancelled: untouched");
    fs.rmSync(path.join(linkDir, "tokens.json")); // the first answer was lost and the session is gone with the account
    const h = deleteInPty({ args: ["--local-only"], browser: false });
    assert.equal(await within(h.exited, 20_000, "the command to end"), 0, h.out);
    assert.match(clean(h.out), /remote identity was deleted/);
    assert.equal(fs.existsSync(linkDir), false);
    assert.equal(google.authorize.length + relay.challenges.length + relay.deletes.length, 0, "no sign-in, no relay call");
  });

  test("needs a terminal and a login; refuses cleanly otherwise", async () => {
    const r = await cli1(["remote", "account", "delete"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /needs an interactive terminal/);
    fs.rmSync(path.join(linkDir, "tokens.json"));
    const h = deleteInPty({ browser: false });
    assert.equal(await within(h.exited, 20_000, "the command to end"), 1);
    assert.match(clean(h.out), /not logged in; run `clamux remote login` first/);
    assert.equal((await cli1(["remote", "account"])).code, 1);
    assert.equal(relay.deletes.length, 0);
  });

  test("no token, code or ID token in anything printed", () => {
    const all = outputs.join("\n");
    for (const s of secrets) assert.ok(!all.includes(s), `output contains ${s.slice(0, 8)}…`);
    assert.ok(secrets.size > 4);
  });
});
