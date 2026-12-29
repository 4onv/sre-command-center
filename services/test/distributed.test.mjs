import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import crypto from "node:crypto";
const require = createRequire(import.meta.url);
const { MemoryState } = require("../shared/state.js");
const { LeaderElector } = require("../shared/leader.js");
const { DistributedRateLimiter } = require("../shared/ratelimit.js");
const { Authenticator } = require("../shared/auth.js");
const { SloEngine } = require("../shared/slo.js");
const { parseTraceparent, formatTraceparent, contextFromRequest,
  childContext, traceHeaders } = require("../shared/tracing.js");

const req = (headers = {}) => ({ headers });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

// ---------- leader election ----------
test("leader: one winner, follower blocked, takeover after release, fencing increases", async () => {
  const store = new MemoryState();
  const a = new LeaderElector(store, { id: "a", leaseMs: 5000 });
  const b = new LeaderElector(store, { id: "b", leaseMs: 5000 });
  assert.equal(await a.tryAcquire(), true);
  assert.equal(await b.tryAcquire(), false);
  assert.equal(a.isLeader(), true); assert.equal(b.isLeader(), false);
  const fence1 = a.fencingToken;
  await a.stop(); // graceful release -> instant takeover
  assert.equal(await b.tryAcquire(), true);
  assert.ok(b.fencingToken > fence1, "fencing token monotonic");
  await b.stop();
});
test("leader: heartbeat renews own lease; lost lease steps down", async () => {
  const store = new MemoryState();
  const a = new LeaderElector(store, { id: "a", leaseMs: 300, heartbeatMs: 100 });
  await a.start();
  assert.equal(a.isLeader(), true);
  await new Promise((r) => setTimeout(r, 450)); // > lease: heartbeat kept it
  assert.equal(a.isLeader(), true);
  await store.set(a.key, "someone-else", { ttlMs: 5000 }); // lease stolen/expired+retaken
  await a.tick();
  assert.equal(a.isLeader(), false, "steps down when renewal CAS fails");
  await a.stop();
});
test("leader: expiry allows takeover (crash without release)", async () => {
  const store = new MemoryState();
  const a = new LeaderElector(store, { id: "a", leaseMs: 150 });
  const b = new LeaderElector(store, { id: "b", leaseMs: 150 });
  assert.equal(await a.tryAcquire(), true);
  assert.equal(await b.tryAcquire(), false);
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(await b.tryAcquire(), true);
  await b.stop();
});
test("leader: overlapping renewals are serialized and late response cannot restore expired term", async () => {
  const store = new MemoryState();
  const a = new LeaderElector(store, { id: "a", leaseMs: 500 });
  assert.equal(await a.tryAcquire(), true);
  const first = a.fencingToken;
  let complete, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const original = store.renewLease.bind(store);
  let calls = 0;
  store.renewLease = async (...args) => {
    calls++;
    const result = await original(...args);
    entered();
    await new Promise(resolve => { complete = resolve; });
    return result;
  };
  const pending = a.tick();
  await started;
  const overlapping = a.tick();
  assert.equal(pending, overlapping);
  assert.equal(calls, 1);
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(a.isLeader(), false);
  complete();
  assert.equal(await pending, false);
  assert.equal(a.isLeader(), false);
  assert.equal(await a.tryAcquire(), true);
  assert.ok(a.fencingToken > first, "renewal after local expiry must use a new term");
  await a.stop();
});
test("leader: stop during an in-flight acquire cannot resurrect leadership", async () => {
  const store = new MemoryState();
  const original = store.acquireLease.bind(store);
  let complete, entered;
  const started = new Promise(resolve => { entered = resolve; });
  store.acquireLease = async (...args) => {
    const token = await original(...args);
    entered();
    await new Promise(resolve => { complete = resolve; });
    return token;
  };
  const a = new LeaderElector(store, { id: "a", leaseMs: 5000 });
  const acquisition = a.tryAcquire();
  await started;
  const stopping = a.stop();
  complete();
  assert.equal(await acquisition, false);
  await stopping;
  assert.equal(a.isLeader(), false);
  assert.equal(await store.get(a.key), null);
});
test("state CAS: compareAndSet/Del only for owner", async () => {
  const s = new MemoryState();
  await s.set("k", "owner", { ttlMs: 5000 });
  assert.equal(await s.compareAndSet("k", "intruder", "x", 5000), false);
  assert.equal(await s.compareAndSet("k", "owner", "owner", 5000), true);
  assert.equal(await s.compareAndDel("k", "intruder"), false);
  assert.equal(await s.compareAndDel("k", "owner"), true);
});

// ---------- distributed rate limit ----------
test("rate limit: quota shared across replicas, window resets", async () => {
  const store = new MemoryState();
  const r1 = new DistributedRateLimiter(store, { scope: "gw", limit: 3, windowMs: 1000 });
  const r2 = new DistributedRateLimiter(store, { scope: "gw", limit: 3, windowMs: 1000 });
  assert.equal((await r1.allow("ip", 0)).ok, true);
  assert.equal((await r2.allow("ip", 0)).ok, true);
  assert.equal((await r1.allow("ip", 0)).ok, true);
  const denied = await r2.allow("ip", 0); // 4th across replicas
  assert.equal(denied.ok, false); assert.ok(denied.retryAfterSec >= 1);
  assert.equal((await r1.allow("other", 0)).ok, true);
  assert.equal((await r1.allow("ip", 1000)).ok, true, "new window");
});

// ---------- SLO snapshot sharing ----------
test("slo: replicas serve identical shared snapshot", async () => {
  const store = new MemoryState();
  const services = { payments: "http://localhost:9" };
  const gw1 = new SloEngine(services, { state: store, instanceId: "gw-1" });
  const gw2 = new SloEngine(services, { state: store, instanceId: "gw-2" });
  gw1.snapshots.get("payments").push(
    { ts: Date.now(), total: 100, errors: 10, up: true, uptimeSeconds: 10 });
  gw1.evaluate("payments");
  await gw1.publishSnapshot();
  const shared = await gw2.reportShared();
  assert.equal(shared.source, "shared");
  assert.equal(shared.instanceId, "gw-1");
  assert.equal(shared.services[0].requests, 100);
  assert.equal(shared.services[0].errors, 10);
  const alerts = await gw2.alertReportShared();
  assert.equal(alerts.active.length, 1, "follower sees leader's firing alert");
  // Stale snapshot -> local fallback
  await store.set(gw1.snapshotKey, JSON.stringify(
    { ts: Date.now() - 10 * 60_000, instanceId: "old", report: gw1.report(), alerts: gw1.alertReport() }));
  assert.equal((await gw2.reportShared()).source, "local");
});

// ---------- OIDC-ready auth ----------
function hs256Jwt(secret, claims, header = {}) {
  const h = b64({ alg: "HS256", typ: "JWT", ...header });
  const p = b64(claims);
  const sig = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}
const nowSec = () => Math.floor(Date.now() / 1000);
test("auth: HS256 JWT valid/expired/wrong-aud/scope, alg none rejected", async () => {
  const auth = new Authenticator({ adminToken: "static-token-123456",
    hs256Secret: "oidc-secret", issuer: "https://issuer.example",
    audience: "aegis", requiredScope: "aegis:admin" });
  const good = hs256Jwt("oidc-secret", { sub: "u1", iss: "https://issuer.example",
    aud: "aegis", exp: nowSec() + 600, scope: "openid aegis:admin" });
  const ok = await auth.verify(req({ authorization: `Bearer ${good}` }));
  assert.equal(ok.ok, true); assert.equal(ok.method, "jwt");
  const expired = hs256Jwt("oidc-secret", { iss: "https://issuer.example",
    aud: "aegis", exp: nowSec() - 3600, scope: "aegis:admin" });
  assert.equal((await auth.verify(req({ authorization: `Bearer ${expired}` }))).error, "token_expired");
  const wrongAud = hs256Jwt("oidc-secret", { iss: "https://issuer.example",
    aud: "other", exp: nowSec() + 600, scope: "aegis:admin" });
  assert.equal((await auth.verify(req({ authorization: `Bearer ${wrongAud}` }))).error, "wrong_audience");
  const noScope = hs256Jwt("oidc-secret", { iss: "https://issuer.example",
    aud: "aegis", exp: nowSec() + 600, scope: "openid" });
  assert.equal((await auth.verify(req({ authorization: `Bearer ${noScope}` }))).error, "missing_required_scope");
  const none = `${b64({ alg: "none" })}.${b64({ exp: nowSec() + 600 })}.`;
  assert.match((await auth.verify(req({ authorization: `Bearer ${none}` }))).error, /alg_not_allowed/);
  const forged = hs256Jwt("attacker-secret", { iss: "https://issuer.example",
    aud: "aegis", exp: nowSec() + 600, scope: "aegis:admin" });
  assert.equal((await auth.verify(req({ authorization: `Bearer ${forged}` }))).error, "bad_signature");
});
test("auth: static token fallback + dev mode", async () => {
  const auth = new Authenticator({ adminToken: "static-token-123456", hs256Secret: "s" });
  assert.equal((await auth.verify(req({ authorization: "Bearer static-token-123456" }))).method, "static");
  assert.equal((await auth.verify(req({ authorization: "Bearer wrong" }))).ok, false);
  assert.equal((await auth.verify(req({}))).ok, false);
  const dev = new Authenticator({ adminToken: "", hs256Secret: "", jwksUrl: "" });
  assert.equal((await dev.verify(req({}))).method, "dev");
});
test("auth: RS256 via JWKS (mock fetch), rotation refetch on unknown kid", async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key-1", alg: "RS256", use: "sig" };
  let fetches = 0;
  const auth = new Authenticator({ adminToken: "", issuer: "https://issuer.example",
    audience: "aegis", jwksUrl: "https://issuer.example/keys",
    fetchImpl: async () => { fetches++; return { ok: true, json: async () => ({ keys: [jwk] }) }; } });
  const sign = (kid) => {
    const h = b64({ alg: "RS256", typ: "JWT", kid });
    const p = b64({ sub: "u2", iss: "https://issuer.example", aud: "aegis", exp: nowSec() + 600 });
    const sig = crypto.sign("RSA-SHA256", Buffer.from(`${h}.${p}`), privateKey).toString("base64url");
    return `${h}.${p}.${sig}`;
  };
  assert.equal((await auth.verify(req({ authorization: `Bearer ${sign("key-1")}` }))).ok, true);
  assert.equal((await auth.verify(req({ authorization: `Bearer ${sign("key-1")}` }))).ok, true);
  assert.equal(fetches, 1, "JWKS cached");
  assert.equal((await auth.verify(req({ authorization: `Bearer ${sign("rotated")}` }))).error, "unknown_kid");
  assert.equal(fetches, 2, "unknown kid forces one refetch");
});

// ---------- tracing ----------
test("tracing: parse/format round-trip, invalid rejected, child keeps trace", () => {
  const ctx = contextFromRequest(req({}));
  const header = formatTraceparent(ctx);
  assert.match(header, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  const parsed = parseTraceparent(header);
  assert.equal(parsed.traceId, ctx.traceId);
  assert.equal(parsed.parentSpanId, ctx.spanId);
  assert.equal(parseTraceparent("garbage"), null);
  assert.equal(parseTraceparent(`00-${"0".repeat(32)}-${"1".repeat(16)}-01`), null);
  const inbound = contextFromRequest(req({ traceparent: header }));
  assert.equal(inbound.traceId, ctx.traceId, "continues incoming trace");
  assert.equal(inbound.parentSpanId, ctx.spanId);
  assert.notEqual(inbound.spanId, ctx.spanId);
  const child = childContext(inbound);
  assert.equal(child.traceId, ctx.traceId);
  assert.equal(child.parentSpanId, inbound.spanId);
  assert.equal(traceHeaders(child)["x-trace-id"], ctx.traceId);
  const fresh = contextFromRequest(req({ traceparent: "invalid" }));
  assert.notEqual(fresh.traceId, ctx.traceId);
});
