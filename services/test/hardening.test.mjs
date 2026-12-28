import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const { tokenOk, RateLimiter, CircuitBreaker, IdempotencyStore,
  validateConfig, rules, AuditWriter, requestId } = require("../shared/hardening.js");
const { MemoryState, RedisState, respEncode, respParse } = require("../shared/state.js");
const { SloEngine } = require("../shared/slo.js");

const req = (headers = {}) => ({ headers });

test("auth: bearer + x-admin-token, constant-time path, 401 cases", () => {
  const tok = "aegis-test-token-123456";
  assert.equal(tokenOk(req({ authorization: `Bearer ${tok}` }), tok), true);
  assert.equal(tokenOk(req({ "x-admin-token": tok }), tok), true);
  assert.equal(tokenOk(req({ authorization: "Bearer wrong-token-123456" }), tok), false);
  assert.equal(tokenOk(req({}), tok), false);
  assert.equal(tokenOk(req({}), ""), true); // dev mode only
});
test("requestId: propagates valid, replaces invalid", () => {
  assert.equal(requestId(req({ "x-request-id": "abc-12345" })), "abc-12345");
  assert.match(requestId(req({ "x-request-id": "bad id!" })), /^[0-9a-f-]{36}$/);
});
test("rate limiter: burst then 429 with retry-after, refills", () => {
  const rl = new RateLimiter({ capacity: 2, refillPerSec: 1 });
  assert.equal(rl.allow("ip", 0).ok, true);
  assert.equal(rl.allow("ip", 0).ok, true);
  const denied = rl.allow("ip", 0);
  assert.equal(denied.ok, false); assert.ok(denied.retryAfterSec >= 1);
  assert.equal(rl.allow("ip", 2000).ok, true);
  assert.equal(rl.allow("other-ip", 0).ok, true);
});
test("circuit breaker: opens, half-open probe, closes", () => {
  const cb = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
  cb.onFailure(0); assert.equal(cb.canRequest(0), true);
  cb.onFailure(0); assert.equal(cb.snapshot().state, "open");
  assert.equal(cb.canRequest(500), false);
  assert.equal(cb.canRequest(1500), true); // half-open probe
  assert.equal(cb.canRequest(1500), false); // only one probe
  cb.onSuccess(); assert.equal(cb.snapshot().state, "closed");
});
test("idempotency: duplicate claim suppressed", () => {
  const s = new IdempotencyStore();
  assert.equal(s.claim("k").fresh, true);
  s.complete("k", "resolved");
  const dup = s.claim("k");
  assert.equal(dup.fresh, false); assert.equal(dup.value, "resolved");
});
test("config validation fails fast with all problems", () => {
  assert.throws(() => validateConfig("svc", [
    ["PORT", 99999, rules.port], ["URL", "not a url", rules.url],
    ["TOKEN", "short", rules.token]]), /PORT.*URL.*TOKEN/s);
  validateConfig("svc", [["PORT", 8080, rules.port]]);
});
test("audit writer rotates and bounds disk", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aegis-audit-"));
  const file = path.join(dir, "audit.jsonl");
  const w = new AuditWriter(file, { maxBytes: 200 });
  for (let i = 0; i < 20; i++) w.write({ i, pad: "x".repeat(50) });
  assert.ok(fs.existsSync(file + ".1"));
  assert.ok(fs.statSync(file).size < 1000);
});
test("memory state: ttl, nx, incr (shared-state fallback)", async () => {
  const s = new MemoryState();
  assert.equal(await s.set("k", "v", { nx: true }), true);
  assert.equal(await s.set("k", "v2", { nx: true }), false);
  assert.equal(await s.get("k"), "v");
  assert.equal(await s.incr("n"), 1); assert.equal(await s.incr("n"), 2);
  await s.set("t", "x", { ttlMs: 1 });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await s.get("t"), null);
});
test("redis adapter: RESP codec + graceful degradation to memory", async () => {
  assert.equal(respEncode(["GET", "k"]), "*2\r\n$3\r\nGET\r\n$1\r\nk\r\n");
  assert.equal(respParse(Buffer.from("+OK\r\n")), "OK");
  assert.equal(respParse(Buffer.from(":42\r\n")), 42);
  assert.equal(respParse(Buffer.from("$3\r\nfoo\r\n")), "foo");
  assert.equal(respParse(Buffer.from("$-1\r\n")), null);
  const dead = new RedisState("redis://127.0.0.1:63999", { timeoutMs: 300 });
  assert.equal(await dead.set("k", "v"), true); // falls back, never throws
  assert.equal(await dead.get("k"), "v");
  assert.equal(await dead.healthy(), false);
});
test("SLO: no traffic is unknown, not 100% healthy", () => {
  const e = new SloEngine({ payments: "http://x" }, { alertMin: 10 });
  e.snapshots.set("payments", [{ ts: Date.now(), total: 0, errors: 0, up: true, uptimeSeconds: 5 }]);
  const s = e.stats("payments");
  assert.equal(s.availability, null); assert.equal(s.burnRate, null);
  assert.equal(s.dataQuality, "no_traffic");
  e.evaluate("payments");
  assert.equal(e.firing.size, 0); // no false alert, no false healthy
});
test("SLO: low traffic flagged, alert needs min requests", () => {
  const e = new SloEngine({ payments: "http://x" }, { alertMin: 10 });
  e.snapshots.set("payments", [{ ts: Date.now(), total: 3, errors: 3, up: true, uptimeSeconds: 5 }]);
  assert.equal(e.stats("payments").dataQuality, "low_traffic");
  e.evaluate("payments");
  assert.equal(e.firing.size, 0);
});

test("SLO: a real metrics scrape counts post-restart requests and errors together", async (t) => {
  const http = await import("node:http");
  const cases = [
    { name: "total reset and error count increases", before: [100, 0, 1000], next: [110, 0, 1001], reset: [15, 15, 1], requests: 25, errors: 15 },
    { name: "both counters reset", before: [100, 20, 1000], next: [110, 20, 1001], reset: [15, 15, 1], requests: 25, errors: 15 },
    { name: "uptime reset even when counters are larger", before: [100, 2, 1000], next: [110, 2, 1001], reset: [120, 12, 1], requests: 130, errors: 12 },
    { name: "counter reset without uptime metric", before: [100, 0, 1000], next: [110, 0, 1001], reset: [15, 15, null], requests: 25, errors: 15 },
    { name: "discontinuous aggregate error delta", before: [100, 0, 1000], next: [110, 0, 1001], reset: [120, 20, 1002], requests: 130, errors: 20 },
    { name: "normal monotonic counters", before: [100, 2, 1000], next: [110, 3, 1001], reset: [120, 5, 1002], requests: 20, errors: 3 },
  ];
  for (const c of cases) await t.test(c.name, async () => {
    let metrics = c.before;
    const server = http.createServer((_req, res) => {
      const [total, errors, uptime] = metrics;
      res.end([
        ...(uptime === null ? [] : ['aegis_uptime_seconds{service="payments"} ' + uptime]),
        'http_requests_total{service="payments",route="POST /payments",status="200"} ' + (total - errors),
        'http_requests_total{service="payments",route="POST /payments",status="500"} ' + errors,
      ].join("\n") + "\n");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const engine = new SloEngine({ payments: "http://127.0.0.1:" + server.address().port }, {
        windowMs: 300000, alertMin: 10,
      });
      await engine.pollOnce();
      metrics = c.next;
      await engine.pollOnce();
      metrics = c.reset;
      await engine.pollOnce();
      const s = engine.stats("payments");
      assert.equal(s.requests, c.requests);
      assert.equal(s.errors, c.errors);
      assert.equal(s.errorRatio, c.errors / c.requests);
      assert.ok(s.availability >= 0 && s.availability <= 1);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
});

test("Redis fallback count preserves evidence of an earlier failed read", async () => {
  const state = new RedisState("redis://127.0.0.1:63999");
  state._cmd = async () => { throw new Error("test connection failure"); };
  assert.equal(await state.get("incident"), null);
  assert.equal(state.degraded, true);
  assert.equal(state.fallbackCount, 1);
  state._cmd = async () => "stored";
  assert.equal(await state.get("incident"), "stored");
  assert.equal(state.degraded, false);
  assert.equal(state.fallbackCount, 1, "successful later read cannot erase fallback evidence");
});
