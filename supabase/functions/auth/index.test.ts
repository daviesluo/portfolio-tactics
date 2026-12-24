// Pin tests for the auth Edge Function's pure helpers — HMAC token
// signing, base64url encoding, IP extraction. The Deno.serve(...)
// entry point is guarded by `import.meta.main`, so importing the
// helpers here does NOT bind a port.
//
// Run locally: `deno test --allow-env supabase/functions/auth/`
// CI runs the same via the deploy workflow.

import { assertEquals, assert, assertNotEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  b64url,
  sign,
  makeToken,
  clientIpFromHeaders,
  WRONG_PASSWORD_DELAY_MS,
  VIEWER_TOKEN_TTL_MS,
  viewerToken,
  checkToken,
  makeSiteToken,
  siteKeyPair,
  siteKeyResponse,
  tokensFor,
  viewerTokenResponse,
  signIn,
  type SignInDeps,
  signInStore,
  type Settled,
  type Take,
  HELD_WAITS_MS,
  makeDeviceToken,
  isKnownDevice,
  GLOBAL_WRONG_MAX,
  BUSY_RETRY_MS,
  DEVICE_MAX_AGE_MS,
} from "./index.ts";
import { verifyToken } from "../data/index.ts";

Deno.test("b64url: url-safe alphabet, no padding", () => {
  const s = b64url("hello world!?");
  // base64url has no '+', '/', or '='. It uses '-' and '_' in their place.
  assert(!s.includes("+"));
  assert(!s.includes("/"));
  assert(!s.includes("="));
});

Deno.test("sign: deterministic HMAC-SHA256 — same payload + secret = same sig", async () => {
  const a = await sign("payload", "secret");
  const b = await sign("payload", "secret");
  assertEquals(a, b);
});

Deno.test("sign: different secret produces a different signature", async () => {
  const a = await sign("payload", "secret-1");
  const b = await sign("payload", "secret-2");
  assertNotEquals(a, b);
});

Deno.test("makeToken + verifyToken roundtrip with the same secret succeeds", async () => {
  const secret = "test-secret-1234";
  const token = await makeToken("admin", secret);
  const v = await verifyToken(token, secret);
  assertEquals(v?.role, "admin");
  // exp is "future" (now + 24h by default).
  assert((v?.exp ?? 0) > Date.now());
});

Deno.test("verifyToken: rejects token signed with a different secret", async () => {
  const token = await makeToken("admin", "secret-A");
  const v = await verifyToken(token, "secret-B");
  assertEquals(v, null);
});

Deno.test("verifyToken: rejects expired tokens", async () => {
  const secret = "test-secret-expired";
  // Negative TTL = exp is in the past → must be rejected even with valid signature.
  const token = await makeToken("admin", secret, -1);
  const v = await verifyToken(token, secret);
  assertEquals(v, null);
});

Deno.test("verifyToken: rejects malformed tokens (no dot, empty parts)", async () => {
  assertEquals(await verifyToken("",        "any"), null);
  assertEquals(await verifyToken("nodothere", "any"), null);
  assertEquals(await verifyToken(".",        "any"), null);
});

Deno.test("verifyToken: refuses to operate with an empty secret", async () => {
  // Edge Function bootstraps with SECRET="" if APP_AUTH_SECRET isn't set.
  // verifyToken must short-circuit rather than match an empty HMAC.
  assertEquals(await verifyToken("a.b", ""), null);
});

Deno.test("clientIpFromHeaders: cf-connecting-ip is IGNORED (Supabase-direct path, header is client-supplied)", () => {
  // Critical security pin: the browser calls *.supabase.co directly,
  // no Cloudflare in front, so `cf-connecting-ip` is whatever the
  // attacker wrote. Honouring it would let them rotate the value per
  // request and bypass per-IP lockout entirely. Only x-real-ip /
  // last-xff (both gateway-set) are trusted.
  const req = new Request("https://x", {
    headers: {
      "cf-connecting-ip": "1.2.3.4",       // attacker-supplied
      "x-real-ip":        "9.9.9.9",       // gateway-truth
      "x-forwarded-for":  "5.6.7.8",
    },
  });
  assertEquals(clientIpFromHeaders(req), "9.9.9.9");
});

Deno.test("clientIpFromHeaders: x-real-ip wins over x-forwarded-for when no cf header", () => {
  const req = new Request("https://x", {
    headers: { "x-real-ip": "9.9.9.9", "x-forwarded-for": "5.6.7.8" },
  });
  assertEquals(clientIpFromHeaders(req), "9.9.9.9");
});

Deno.test("clientIpFromHeaders: x-forwarded-for takes the LAST entry, not the first", () => {
  // Proxies append as they forward, so the last hop is the gateway's
  // truth. The first entry is what the original client sent and is
  // trivially spoofable — a per-IP limiter that keys off the first
  // entry can be bypassed by rotating `x-forwarded-for: 1.2.3.4`.
  const req = new Request("https://x", {
    headers: { "x-forwarded-for": "spoofed-by-client, 10.0.0.2, 172.16.0.5" },
  });
  assertEquals(clientIpFromHeaders(req), "172.16.0.5");
});

Deno.test("clientIpFromHeaders: x-forwarded-for with one entry returns that entry", () => {
  const req = new Request("https://x", { headers: { "x-forwarded-for": "10.0.0.1" } });
  assertEquals(clientIpFromHeaders(req), "10.0.0.1");
});

Deno.test("clientIpFromHeaders: missing headers → 'unknown' sentinel (limiter keys safely)", () => {
  assertEquals(clientIpFromHeaders(new Request("https://x")), "unknown");
});

Deno.test("WRONG_PASSWORD_DELAY_MS is on (regressions to 0 would re-open the brute-force window)", () => {
  // 4-digit numeric passwords have a 10⁴ keyspace; per-IP lockout
  // can be bypassed by IP rotation, so the response-latency throttle
  // is the secondary defense. Pin it on so a future refactor that
  // accidentally drops the await would break CI.
  assert(WRONG_PASSWORD_DELAY_MS >= 200);
});

// ---- The operator's viewer token (`?action=viewer-token`; Davies, 2026-10-29) --------------------------------------
// Invented secrets, as every fixture's.
const VT_ENV = { cronSecret: "cron-test-secret", viewerPwd: "ro-pass-test", roPwd: "ro-pass-test", adminPwd: "admin-pass-test", secret: "sign-test-secret" };
const leaks = (body: Record<string, unknown>) =>
  [VT_ENV.cronSecret, VT_ENV.viewerPwd, VT_ENV.roPwd, VT_ENV.adminPwd, VT_ENV.secret].filter((v) => JSON.stringify(body).includes(v));

Deno.test("viewerToken: only the cron bearer gets one; a missing, wrong or empty bearer is 401 and says nothing else", async () => {
  for (const auth of [null, "", "Bearer ", "Bearer wrong", "cron-test-secret", "Basic cron-test-secret", `Bearer ${VT_ENV.cronSecret}x`]) {
    const out = await viewerToken(auth, VT_ENV);
    assertEquals(out.status, 401, String(auth));
    assertEquals(out.body, { error: "unauthorised" });
  }
  // No CRON_SECRET configured: nothing, not even an empty bearer, opens it.
  assertEquals((await viewerToken("Bearer ", { ...VT_ENV, cronSecret: "" })).status, 503);
});

Deno.test("viewerToken: a read-only token of 30 minutes that the verifying functions accept, and never a password", async () => {
  const t0 = Date.now();
  const out = await viewerToken(`Bearer ${VT_ENV.cronSecret}`, VT_ENV);
  assertEquals(out.status, 200);
  assertEquals(Object.keys(out.body).sort(), ["exp", "role", "site", "token"]);
  assertEquals(out.body.role, "ro");
  const v = await verifyToken(out.body.token as string, VT_ENV.secret);
  assertEquals(v?.role, "ro");
  assertEquals(v?.exp, out.body.exp);
  assert(VIEWER_TOKEN_TTL_MS <= 30 * 60 * 1000);
  assert((out.body.exp as number) >= t0 + VIEWER_TOKEN_TTL_MS && (out.body.exp as number) <= Date.now() + VIEWER_TOKEN_TTL_MS);
  // Signed with the app's secret, so another secret's check refuses it.
  assertEquals(await verifyToken(out.body.token as string, "another-secret"), null);
  assertEquals(leaks(out.body), []);
});

Deno.test("viewerToken: no token unless the stored password IS the read-only one; never admin", async () => {
  const bearer = `Bearer ${VT_ENV.cronSecret}`;
  const admin = await viewerToken(bearer, { ...VT_ENV, viewerPwd: VT_ENV.adminPwd });
  assertEquals(admin.status, 409);
  const other = await viewerToken(bearer, { ...VT_ENV, viewerPwd: "something-else" });
  assertEquals(other.status, 409);
  const unset = await viewerToken(bearer, { ...VT_ENV, viewerPwd: "" });
  assertEquals(unset.status, 503);
  const unconfigured = await viewerToken(bearer, { ...VT_ENV, secret: "" });
  assertEquals(unconfigured.status, 500);
  for (const o of [admin, other, unset, unconfigured]) {
    assertEquals(o.body.token, undefined);
    assertEquals(leaks(o.body), []);
  }
});

Deno.test("viewer-token route: other requests go on to the password form; a refusal waits, nothing is cached", async () => {
  assertEquals(await viewerTokenResponse(new Request("https://x/auth", { method: "POST" }), VT_ENV), null);
  assertEquals(await viewerTokenResponse(new Request("https://x/auth?action=other", { method: "POST" }), VT_ENV), null);
  const t0 = Date.now();
  const refused = await viewerTokenResponse(new Request("https://x/auth?action=viewer-token", { method: "POST", headers: { authorization: "Bearer nope" } }), VT_ENV);
  assertEquals(refused?.status, 401);
  assert(Date.now() - t0 >= WRONG_PASSWORD_DELAY_MS - 5);
  assertEquals(refused?.headers.get("cache-control"), "no-store");
  await refused?.body?.cancel();
  const ok = await viewerTokenResponse(new Request("https://x/auth?action=viewer-token", { method: "POST", headers: { authorization: `Bearer ${VT_ENV.cronSecret}` } }), VT_ENV);
  assertEquals(ok?.status, 200);
  assertEquals(ok?.headers.get("cache-control"), "no-store");
  const body = await ok!.json();
  assertEquals(body.role, "ro");
  assertEquals(leaks(body), []);
});

// ---- The operator's check token (`?action=check-token`; Davies, 2026-11-05) -----------------------------------------
// The viewer's token no longer opens the Agents page; the operator's check of it on the real site needs its own kind.
Deno.test("checkToken: only the cron bearer gets one; a missing, wrong or empty bearer is 401 and says nothing else", async () => {
  for (const auth of [null, "", "Bearer ", "Bearer wrong", "cron-test-secret", `Bearer ${VT_ENV.cronSecret}x`]) {
    const out = await checkToken(auth, VT_ENV);
    assertEquals([out.status, out.body], [401, { error: "unauthorised" }], String(auth));
  }
  assertEquals((await checkToken("Bearer ", { ...VT_ENV, cronSecret: "" })).status, 503);
  assertEquals((await checkToken(`Bearer ${VT_ENV.cronSecret}`, { ...VT_ENV, secret: "" })).status, 500);
});

Deno.test("checkToken: a token of role check, 30 minutes, that the verifying functions accept; no password is read or returned", async () => {
  const out = await checkToken(`Bearer ${VT_ENV.cronSecret}`, { cronSecret: VT_ENV.cronSecret, secret: VT_ENV.secret });
  assertEquals(out.status, 200);
  assertEquals(Object.keys(out.body).sort(), ["exp", "role", "site", "token"]);
  const v = await verifyToken(out.body.token as string, VT_ENV.secret);
  assertEquals([v?.role, v?.exp], ["check", out.body.exp]);
  assert((out.body.exp as number) <= Date.now() + VIEWER_TOKEN_TTL_MS);
  assertEquals(leaks(out.body), []);
});

Deno.test("check-token route: answered beside viewer-token, never cached, a refusal after the wrong-password delay", async () => {
  const t0 = Date.now();
  const refused = await viewerTokenResponse(new Request("https://x/auth?action=check-token", { method: "POST", headers: { authorization: "Bearer nope" } }), VT_ENV);
  assertEquals(refused?.status, 401);
  assert(Date.now() - t0 >= WRONG_PASSWORD_DELAY_MS - 5);
  await refused?.body?.cancel();
  const ok = await viewerTokenResponse(new Request("https://x/auth?action=check-token", { method: "POST", headers: { authorization: `Bearer ${VT_ENV.cronSecret}` } }), VT_ENV);
  assertEquals([ok?.status, ok?.headers.get("cache-control")], [200, "no-store"]);
  assertEquals((await ok!.json()).role, "check");
});

// ---- The site gate's session (`site`; Davies, 2026-11-05: "任何人不登录应该任何东西都下载不了才行") ---------------------------
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4)), (c) => c.charCodeAt(0));
const gateKey = async (x: string) => await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x }, { name: "Ed25519" }, false, ["verify"]);

Deno.test("siteKeyPair: derived from the app secret alone, the same each time, another for another secret; the vector src/app/site_gate.test.js derives too", async () => {
  const a = await siteKeyPair(VT_ENV.secret), b = await siteKeyPair(VT_ENV.secret), c = await siteKeyPair("another-secret");
  assertEquals(a.x, b.x);
  assertNotEquals(a.x, c.x);
  // The same derivation in Node (site_gate.test.js) must find the same public key: the two halves agree.
  assertEquals(a.x, "adDDQi7Ctm1iYnq-wM4zd3Kyjh18PZ-HIgrtaXBifyY");
});

Deno.test("tokensFor: the app's token and the site's, one role and one expiry; the site's verifies with the public key alone", async () => {
  const t = await tokensFor("ro", 60_000, VT_ENV.secret);
  assertEquals((await verifyToken(t.token, VT_ENV.secret))?.role, "ro");
  const [p, s] = t.site.split(".");
  assertEquals(JSON.parse(new TextDecoder().decode(unb64(p))), { role: "ro", exp: t.exp, kind: "site" });
  const pub = await gateKey((await siteKeyPair(VT_ENV.secret)).x);
  assert(await crypto.subtle.verify({ name: "Ed25519" }, pub, unb64(s), new TextEncoder().encode(p)));
  // Another secret's key refuses it; and the site's token is no app token (the data functions refuse it).
  assert(!(await crypto.subtle.verify({ name: "Ed25519" }, await gateKey((await siteKeyPair("another-secret")).x), unb64(s), new TextEncoder().encode(p))));
  assertEquals(await verifyToken(t.site, VT_ENV.secret), null);
  assertEquals((await makeSiteToken("admin", 5, VT_ENV.secret)).split(".").length, 2);
});

Deno.test("the operator's tokens carry the site's session too, of their own role and expiry", async () => {
  const out = await checkToken(`Bearer ${VT_ENV.cronSecret}`, VT_ENV);
  const claims = JSON.parse(new TextDecoder().decode(unb64((out.body.site as string).split(".")[0])));
  assertEquals(claims, { role: "check", exp: out.body.exp, kind: "site" });
});

Deno.test("site-key route: the public key for anyone, by GET, cached a few minutes; no key without the app secret; others go on", async () => {
  assertEquals(await siteKeyResponse(new Request("https://x/auth", { method: "POST" }), VT_ENV.secret), null);
  const r = await siteKeyResponse(new Request("https://x/auth?action=site-key"), VT_ENV.secret);
  assertEquals([r?.status, r?.headers.get("cache-control")], [200, "public, max-age=300"]);
  assertEquals(await r!.json(), { keys: [{ kty: "OKP", crv: "Ed25519", x: (await siteKeyPair(VT_ENV.secret)).x }] });
  const none = await siteKeyResponse(new Request("https://x/auth?action=site-key"), "");
  assertEquals(none?.status, 500);
  await none?.body?.cancel();
});

// ---- The password form (signIn): the audit of 2026-11-21, A2. Until then the flow lived inside Deno.serve, untested. ----

const SECRET = "test-secret-for-the-password-form";
const ENVS = { adminPwd: "the-admin-password", roPwd: "the-viewer-password", secret: SECRET };
type Calls = { take: number; settle: number; giveBack: number; waited: number[]; reports: string[] };
const GO: Take = { go: true, take: 7 };
/** The sign-in on canned answers: `takes` one after another (the last one stands), `settled` and `back` for every call. */
function signInDeps(o: { takes?: (Take | null)[]; settled?: (Settled | null)[]; back?: boolean; now?: number } = {}): { d: SignInDeps; calls: Calls } {
  const calls: Calls = { take: 0, settle: 0, giveBack: 0, waited: [], reports: [] };
  const nth = <T>(xs: T[], i: number) => xs[Math.min(i, xs.length - 1)];
  const d: SignInDeps = {
    env: ENVS,
    now: () => o.now ?? 1_800_000_000_000,
    take: () => Promise.resolve(nth(o.takes ?? [GO], calls.take++)),
    settleWrong: () => Promise.resolve(nth(o.settled ?? [{ attempts: 1, lockoutUntil: null, lockedOut: false, wrongHour: 1 }], calls.settle++)),
    giveBack: () => { calls.giveBack++; return Promise.resolve(o.back ?? true); },
    wait: (ms) => { calls.waited.push(ms); return Promise.resolve(); },
    report: (kind) => { calls.reports.push(kind); return Promise.resolve(); },
  };
  return { d, calls };
}
const form = (body: unknown) => new Request("https://x.supabase.co/functions/v1/auth", {
  method: "POST", headers: { "x-real-ip": "203.0.113.7", "content-type": "application/json" }, body: JSON.stringify(body),
});

Deno.test("signIn: the right password gives the app's token, the site's and a device proof; its attempt is given back", async () => {
  const { d, calls } = signInDeps();
  const r = await signIn(form({ password: ENVS.adminPwd }), d);
  assertEquals([r.status, r.body.role], [200, "admin"]);
  assertEquals((await verifyToken(String(r.body.token), SECRET))?.role, "admin");
  assert(typeof r.body.site === "string");
  assertEquals(await isKnownDevice(r.body.device, SECRET, 1_800_000_000_000), true);
  assertEquals([calls.take, calls.giveBack, calls.settle, calls.waited.length], [1, 1, 0, 0]);
  const ro = await signIn(form({ password: ENVS.roPwd }), signInDeps().d);
  assertEquals([ro.status, ro.body.role], [200, "ro"]);
});

Deno.test("signIn: a device that proves it signed in before gets no second proof", async () => {
  const device = await makeDeviceToken(SECRET, 1_800_000_000_000 - 86400e3);
  const r = await signIn(form({ password: ENVS.adminPwd, device }), signInDeps().d);
  assertEquals([r.status, "device" in r.body], [200, false]);
});

Deno.test("signIn: while the attempt cannot be taken nothing is judged, not even the right password (it failed open until 2026-11-21)", async () => {
  for (const password of [ENVS.adminPwd, "a wrong one"]) {
    const { d, calls } = signInDeps({ takes: [null] });
    const r = await signIn(form({ password }), d);
    assertEquals([r.status, r.body], [503, { error: "unavailable" }]);
    assertEquals([calls.settle, calls.giveBack, calls.waited.length], [0, 0, 0]);
  }
});

Deno.test("signIn: a wrong password that cannot be counted is 503, never \"attempt 0 of 3\"; a take is sent again once, the old way's count is not", async () => {
  const { d, calls } = signInDeps({ settled: [null] });
  const r = await signIn(form({ password: "a wrong one" }), d);
  assertEquals([r.status, r.body], [503, { error: "unavailable" }]);
  assertEquals([calls.waited, calls.settle], [[WRONG_PASSWORD_DELAY_MS], 2]);
  const second = signInDeps({ settled: [null, { attempts: 2, lockoutUntil: null, lockedOut: false, wrongHour: 2 }] });
  assertEquals((await signIn(form({ password: "a wrong one" }), second.d)).body, { error: "invalid", attempts: 2, attemptsLeft: 1 });
  const old = signInDeps({ takes: [{ go: true, take: null }], settled: [null] });
  assertEquals([(await signIn(form({ password: "a wrong one" }), old.d)).status, old.calls.settle], [503, 1]);
});

Deno.test("signIn: a wrong password is counted, then waits, and says what is left", async () => {
  const { d, calls } = signInDeps({ settled: [{ attempts: 2, lockoutUntil: null, lockedOut: false, wrongHour: 5 }] });
  const order: string[] = [];
  const r = await signIn(form({ password: "a wrong one" }), {
    ...d,
    settleWrong: (...a) => { order.push("count"); return d.settleWrong(...a); },
    wait: (ms) => { order.push("wait"); return d.wait(ms); },
  });
  assertEquals([r.status, r.body], [401, { error: "invalid", attempts: 2, attemptsLeft: 1 }]);
  assertEquals([order, calls.waited, calls.giveBack], [["count", "wait"], [WRONG_PASSWORD_DELAY_MS], 0]);
  // The third locks the address, as before.
  const locked = await signIn(form({ password: "a wrong one" }), signInDeps({ settled: [{ attempts: 0, lockoutUntil: 1_900_000_000_000, lockedOut: true, wrongHour: 3 }] }).d);
  assertEquals([locked.status, locked.body], [429, { error: "locked", lockoutUntil: 1_900_000_000_000 }]);
});

Deno.test("signIn: a locked address, and a spent budget, are refused with the password unjudged and nothing counted", async () => {
  for (const password of [ENVS.adminPwd, "a wrong one"]) {
    const { d, calls } = signInDeps({ takes: [{ go: false, why: "locked", until: 1_800_000_060_000 }] });
    const r = await signIn(form({ password }), d);
    assertEquals([r.status, r.body], [429, { error: "locked", lockoutUntil: 1_800_000_060_000 }]);
    assertEquals([calls.take, calls.settle, calls.giveBack, calls.waited.length], [1, 0, 0, 0]);
    const spent = signInDeps({ takes: [{ go: false, why: "spent", until: null }] });
    const b = await signIn(form({ password }), spent.d);
    assertEquals([b.status, b.body], [429, { error: "busy", lockoutUntil: 1_800_000_000_000 + BUSY_RETRY_MS }]);
    assertEquals([spent.calls.take, spent.calls.settle, spent.calls.giveBack, spent.calls.waited.length], [1, 0, 0, 0]);
  }
});

Deno.test("signIn: held by requests still being judged, it asks again a few times, then says busy until the hold lapses", async () => {
  const held: Take = { go: false, why: "held", until: 1_800_000_030_000 };
  const later = signInDeps({ takes: [held, held, GO] });
  assertEquals((await signIn(form({ password: ENVS.adminPwd }), later.d)).status, 200);
  assertEquals([later.calls.take, later.calls.waited], [3, HELD_WAITS_MS.slice(0, 2)]);
  const never = signInDeps({ takes: [held] });
  const r = await signIn(form({ password: ENVS.adminPwd }), never.d);
  assertEquals([r.status, r.body], [429, { error: "busy", lockoutUntil: 1_800_000_030_000 }]);
  assertEquals([never.calls.take, never.calls.settle, never.calls.giveBack], [HELD_WAITS_MS.length + 1, 0, 0]);
});

Deno.test("signIn: a right password whose give-back fails is signed in all the same, tried twice and said in the errors box", async () => {
  const { d, calls } = signInDeps({ back: false });
  assertEquals((await signIn(form({ password: ENVS.adminPwd }), d)).status, 200);
  assertEquals([calls.giveBack, calls.settle, calls.reports], [2, 0, ["auth.give_back"]]);
});

Deno.test("signIn: the wrong password that spends the budget is said in the errors box, once", async () => {
  const at = (wrongHour: number | null) => signInDeps({ settled: [{ attempts: 1, lockoutUntil: null, lockedOut: false, wrongHour }] });
  const spent = at(GLOBAL_WRONG_MAX);
  await signIn(form({ password: "a wrong one" }), spent.d);
  assertEquals(spent.calls.reports, ["auth.budget"]);
  for (const n of [GLOBAL_WRONG_MAX - 1, GLOBAL_WRONG_MAX + 1, null]) {
    const other = at(n);
    assertEquals((await signIn(form({ password: "a wrong one" }), other.d)).status, 401);
    assertEquals(other.calls.reports, []);
  }
});

// ---- Passwords sent together (AUTH-COUNT-FIRST, 2026-12-23): the function's own store and flow on a PostgREST of the database's
// functions, 0011, 0360 and 0875, each call atomic and answered after a turn of its own, so requests interleave. The same cases run
// against a real Postgres in bin/auth-take-check.ts. ------------------------------------------------------------------------------
const DAY = 86400e3;
function database(o: { has0875?: boolean; down?: (path: string) => boolean; quick?: boolean } = {}) {
  const db = {
    now: Date.now(), has0875: o.has0875 ?? true, down: o.down ?? (() => false), nextId: 1,
    attempts: new Map<string, { attempts: number; lockoutUntil: number | null; lockouts: number }>(),
    wrong: [] as number[], takes: [] as { id: number; ip: string; known: boolean; at: number }[], called: [] as string[],
  };
  const wrongHour = () => db.wrong.filter((t) => t > db.now - 3600e3).length;
  const bump = (ip: string, max: number, ms: number) => {
    const r = db.attempts.get(ip) ?? { attempts: 0, lockoutUntil: null, lockouts: 0 };
    if (++r.attempts >= max) { r.attempts = 0; r.lockoutUntil = db.now + Math.min(ms * 2 ** Math.min(r.lockouts, 30), 30 * DAY); r.lockouts++; }
    db.attempts.set(ip, r);
    return { attempts_out: r.attempts, lockout_until_out: r.lockoutUntil, locked_out: r.lockoutUntil != null && r.lockoutUntil > db.now };
  };
  // deno-lint-ignore no-explicit-any
  const fns: Record<string, (a: any) => unknown> = {
    auth_state: (a) => [{ lockout_until: db.attempts.get(a._ip)?.lockoutUntil ?? null, wrong_hour: wrongHour() }],
    bump_auth_attempt: (a) => [bump(a._ip, a._max, a._lockout_ms)],
    auth_budget_bump: () => { db.wrong.push(db.now); return wrongHour(); },
    auth_take: (a) => {
      const no = (outcome: string, until_ms: number | null = null) => [{ outcome, take_id: null, until_ms }];
      db.takes = db.takes.filter((t) => t.at >= db.now - 3600e3);
      const row = db.attempts.get(a._ip);
      if (row?.lockoutUntil && row.lockoutUntil > db.now) return no("locked", row.lockoutUntil);
      if (!a._known && wrongHour() >= a._budget) return no("spent");
      if (!a._known && wrongHour() + db.takes.filter((t) => !t.known).length >= a._budget) return no("held");
      const mine = db.takes.filter((t) => t.ip === a._ip && t.at > db.now - 60e3);
      if (mine.length && (row?.attempts ?? 0) + mine.length >= a._max) return no("held", mine[0].at + 60e3);
      db.takes.push({ id: db.nextId, ip: a._ip, known: a._known, at: db.now });
      return [{ outcome: "go", take_id: db.nextId++, until_ms: null }];
    },
    auth_settle_wrong: (a) => {
      const t = db.takes.find((x) => x.id === a._take && x.ip === a._ip);
      if (!t) {
        const r = db.attempts.get(a._ip);
        return [{ attempts_out: r?.attempts ?? 0, lockout_until_out: r?.lockoutUntil ?? null, locked_out: (r?.lockoutUntil ?? 0) > db.now, wrong_hour_out: null }];
      }
      db.takes = db.takes.filter((x) => x !== t);
      if (!t.known) db.wrong.push(db.now);
      return [{ ...bump(a._ip, a._max, a._lockout_ms), wrong_hour_out: t.known ? null : wrongHour() }];
    },
    auth_give_back: (a) => { db.takes = db.takes.filter((x) => x.id !== a._take); if (a._clear) db.attempts.delete(a._ip); return null; },
  };
  const fetcher = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = String(url).split("/rest/v1/")[1];
    await new Promise((r) => setTimeout(r, Math.random() * 3));
    db.called.push(path.replace(/^rpc\//, "").replace(/\?.*/, ""));
    if (db.down(path)) return new Response("{}", { status: 500 });
    if (path.startsWith("auth_attempts?ip=eq.") && init?.method === "DELETE") {
      db.attempts.delete(decodeURIComponent(path.slice("auth_attempts?ip=eq.".length)));
      return new Response(null, { status: 204 });
    }
    const name = path.replace(/^rpc\//, "");
    if (!fns[name] || (!db.has0875 && /^auth_(take|settle_wrong|give_back)$/.test(name))) {
      return new Response(JSON.stringify({ code: "PGRST202", message: `Could not find the function public.${name}` }), { status: 404 });
    }
    return new Response(JSON.stringify(fns[name](JSON.parse(String(init?.body)))));
  };
  const store = signInStore({ url: "https://db.test", headers: {}, fetch: fetcher as typeof fetch });
  const compared = { n: 0 };   // a password judged is one settled wrong or given back
  const d: SignInDeps = {
    env: ENVS, now: () => db.now, take: store.take,
    settleWrong: (...a) => { compared.n++; return store.settleWrong(...a); },
    giveBack: (...a) => { compared.n++; return store.giveBack(...a); },
    wait: (ms) => new Promise((r) => setTimeout(r, o.quick ? 0 : ms / 20)), report: () => Promise.resolve(),
  };
  const from = (password: string, ip = "203.0.113.7", device?: string) => signIn(new Request("https://x.supabase.co/functions/v1/auth", {
    method: "POST", headers: { "x-real-ip": ip }, body: JSON.stringify({ password, device }),
  }), d);
  return { db, compared, from };
}
const together = <T>(n: number, f: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));

Deno.test("sign-in burst: of 50 wrong passwords sent together from one address three are compared, and it is locked for the day", async () => {
  const { db, compared, from } = database();
  const out = await together(50, (i) => from(`guess ${i}`));
  assertEquals(compared.n, 3);
  assertEquals(out.map((r) => r.status).sort().slice(0, 3), [401, 401, 429]);
  assertEquals(out.filter((r) => r.body.error === "locked" && r.body.lockoutUntil === db.now + DAY).length, 48);
  assertEquals([db.takes.length, db.wrong.length, db.attempts.get("203.0.113.7")?.lockouts], [0, 3, 1]);
  // The same burst without the take (a database from before 0875) passes the limit: what this test would show were it gone.
  const old = database({ has0875: false });
  await together(50, (i) => old.from(`guess ${i}`));
  assert(old.compared.n > 3, `${old.compared.n} compared`);
});

Deno.test("sign-in burst: the right password among them, after the three, is not compared either", async () => {
  const { db, compared, from } = database();
  const three = together(3, (i) => from(`guess ${i}`));
  while (db.nextId < 4) await new Promise((r) => setTimeout(r, 0));   // the three takes are out
  const rest = together(47, (i) => from(i === 10 ? ENVS.adminPwd : `guess ${i + 3}`));
  await three;
  assertEquals([...new Set((await rest).map((r) => `${r.status} ${r.body.error}`))], ["429 locked"]);
  assertEquals(compared.n, 3);
});

Deno.test("sign-in burst: from many addresses no more than the hour's budget is compared; a known device is judged beside it", async () => {
  const { db, compared, from } = database();
  const out = await together(100, (i) => from(`guess ${i}`, `198.51.100.${i}`));
  assertEquals([compared.n, db.wrong.length], [GLOBAL_WRONG_MAX, GLOBAL_WRONG_MAX]);
  assertEquals(out.filter((r) => r.status === 429 && r.body.error === "busy").length, 80);
  assertEquals((await from(ENVS.adminPwd, "192.0.2.1")).status, 429);
  assertEquals((await from(ENVS.adminPwd, "192.0.2.1", await makeDeviceToken(SECRET, db.now))).status, 200);
});

Deno.test("sign-in: right at the first, second and third try; each clears the address's count", async () => {
  for (const wrongs of [0, 1, 2]) {
    const { db, from } = database();
    for (let i = 0; i < wrongs; i++) assertEquals((await from("a wrong one")).body, { error: "invalid", attempts: i + 1, attemptsLeft: 2 - i });
    assertEquals((await from(ENVS.adminPwd)).status, 200);
    assertEquals([db.attempts.size, db.takes.length, db.wrong.length], [0, 0, wrongs]);
  }
});

Deno.test("sign-in: three wrong lock for a day, the next three for two, up to thirty; a lapsed lockout holds nobody", async () => {
  const { db, from } = database({ quick: true });
  const device = await makeDeviceToken(SECRET, db.now);   // held by its address alone, not by the hour's budget
  for (const days of [1, 2, 4, 8, 16, 30, 30]) {
    for (const status of [401, 401, 429]) assertEquals((await from("a wrong one", undefined, device)).status, status);
    assertEquals((await from(ENVS.adminPwd, undefined, device)).body, { error: "locked", lockoutUntil: db.now + days * DAY });
    db.now += days * DAY + 1;
  }
  assertEquals((await from(ENVS.adminPwd, undefined, device)).status, 200);
});

Deno.test("sign-in: ten tabs or people behind one address with the right password at once all sign in, after two wrong ones too", async () => {
  for (const wrongs of [0, 2]) {
    const { db, from } = database();
    for (let i = 0; i < wrongs; i++) await from("a wrong one");
    assertEquals((await together(10, () => from(ENVS.adminPwd))).map((r) => r.status), Array(10).fill(200));
    assertEquals([db.attempts.size, db.takes.length], [0, 0]);
  }
});

Deno.test("sign-in: the viewer's password leaves the count of wrong ones, the admin's clears it, before 0875 too", async () => {
  for (const has0875 of [true, false]) {
    const { db, from } = database({ has0875 });
    for (let i = 0; i < 2; i++) assertEquals((await from("a guess at the admin's")).status, 401);
    assertEquals([(await from(ENVS.roPwd)).body.role, db.attempts.get("203.0.113.7")?.attempts, db.takes.length], ["ro", 2, 0]);
    assertEquals((await from("a third guess")).body.error, "locked");
    const again = database({ has0875 });
    for (let i = 0; i < 2; i++) await again.from("a slip of the owner's");
    assertEquals([(await again.from(ENVS.adminPwd)).body.role, again.db.attempts.size, again.db.takes.length], ["admin", 0, 0]);
  }
});

Deno.test("sign-in: a give-back that never lands signs its owner in, never locks, and holds its try for a minute", async () => {
  const { db, from } = database({ down: (p) => p.includes("auth_give_back") });
  for (let i = 0; i < 3; i++) assertEquals((await from(ENVS.adminPwd)).status, 200);
  assertEquals(db.takes.length, 3);
  // All three tries are out: the next is told to come back within the minute, and nothing is locked.
  assertEquals((await from(ENVS.adminPwd)).body, { error: "busy", lockoutUntil: db.now + 60e3 });
  db.now += 60e3;
  assertEquals([(await from(ENVS.adminPwd)).status, db.attempts.size], [200, 0]);
});

Deno.test("sign-in: a wrong password whose count never lands is 503 and leaves its try out; unknown devices still get no more than the budget", async () => {
  const { db, compared, from } = database({ down: (p) => p.includes("auth_settle_wrong"), quick: true });
  for (let minute = 0; minute < 30; minute++) {
    for (let i = 0; i < 3; i++) await from("a wrong one");
    db.now += 60e3;
  }
  assertEquals(compared.n / 2, GLOBAL_WRONG_MAX);   // each settle is sent twice
  assertEquals(db.attempts.size, 0);
});

Deno.test("sign-in, function before migration: the old way, on the old functions alone, answers as before; and 0875 is used from the call it is there", async () => {
  const { db, from } = database({ has0875: false });
  assertEquals((await from("a wrong one")).body, { error: "invalid", attempts: 1, attemptsLeft: 2 });
  assertEquals([...new Set(db.called)], ["auth_take", "auth_state", "bump_auth_attempt", "auth_budget_bump"]);
  assertEquals([(await from(ENVS.adminPwd)).status, db.attempts.size], [200, 0]);
  for (const status of [401, 401]) assertEquals((await from("a wrong one")).status, status);
  // The migration lands: the count so far stands.
  db.has0875 = true;
  db.called = [];
  assertEquals((await from("a wrong one")).body, { error: "locked", lockoutUntil: db.now + DAY });
  assertEquals(db.called, ["auth_take", "auth_settle_wrong"]);
  // Taken away again (its undo): the lockout still holds, and the old way reads it.
  db.has0875 = false;
  assertEquals((await from(ENVS.adminPwd)).body, { error: "locked", lockoutUntil: db.now + DAY });
  // The budget too, before the migration as after it.
  db.wrong = Array(GLOBAL_WRONG_MAX).fill(db.now);
  assertEquals((await from(ENVS.adminPwd, "192.0.2.9")).body.error, "busy");
});

Deno.test("sign-in store: only an unknown function takes the old way; any other refusal is no take", async () => {
  for (const [status, body] of [[500, "{}"], [404, "not found"], [403, '{"code":"42501"}'], [200, "[]"], [200, '[{"outcome":"go","take_id":null}]'], [200, '[{"outcome":"else"}]']] as const) {
    const asked: string[] = [];
    const store = signInStore({ url: "https://db.test", headers: {}, fetch: ((u: string) => { asked.push(u); return Promise.resolve(new Response(body, { status })); }) as unknown as typeof fetch });
    assertEquals([await store.take("ip", false), asked.length], [null, 1]);
  }
});

Deno.test("isKnownDevice: only a proof this function signed, of the right kind and age", async () => {
  const now = 1_800_000_000_000;
  const good = await makeDeviceToken(SECRET, now);
  assertEquals(await isKnownDevice(good, SECRET, now), true);
  assertEquals(await isKnownDevice(good, "another-secret", now), false);
  assertEquals(await isKnownDevice(good, SECRET, now + DEVICE_MAX_AGE_MS + 1), false);
  assertEquals(await isKnownDevice(await makeDeviceToken(SECRET, now + 3600e3), SECRET, now), false);
  for (const bad of [undefined, null, 7, "", "a.b", good.slice(0, -2) + "zz", "x".repeat(600)]) assertEquals(await isKnownDevice(bad, SECRET, now), false);
  // An app token is not a device proof, and a device proof is not an app token.
  assertEquals(await isKnownDevice(await makeToken("admin", SECRET), SECRET, now), false);
  assertEquals(await verifyToken(good, SECRET), null);
});

Deno.test("signIn: unconfigured, or a body that is not JSON (it takes no attempt)", async () => {
  const { d, calls } = signInDeps();
  assertEquals((await signIn(form({ password: "x" }), { ...d, env: { ...ENVS, secret: "" } })).status, 500);
  const raw = new Request("https://x.supabase.co/functions/v1/auth", { method: "POST", body: "not json" });
  assertEquals([(await signIn(raw, d)).status, calls.take], [400, 0]);
});
