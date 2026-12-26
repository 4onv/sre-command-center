import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
import { EventEmitter } from "node:events";
process.env.AEGIS_ADMIN_TOKEN = "test-admin-token-123456";
const require = createRequire(import.meta.url);
const { MemoryState, RedisState, respParseAt, tlsOptionsFromEnv } =
  require("../shared/state.js");
const { IncidentStore } = require("../shared/incident-store.js");
const { DistributedRateLimiter } = require("../shared/ratelimit.js");
const { createService } = require("../shared/service.js");
const { OtlpExporter, configureTracing, startSpan, flushSpans,
        parseOtlpHeaders } = require("../shared/tracing.js");

// ---------- Redis-backed incident/audit store: follower reads ----------
test("incident store: follower reads leader incidents/audit, ids unique", async () => {
  const shared = new MemoryState(); // stands in for Redis
  const leader = new IncidentStore(shared);
  const follower = new IncidentStore(shared);
  const id1 = await leader.nextId();
  const id2 = await follower.nextId();
  assert.notEqual(id1, id2, "shared INCR: no id collision across replicas");
  const incident = { id: id1, service: "payments", state: "remediating",
    openedTs: new Date().toISOString(), reason: "harmful_fault",
    timeline: [{ ts: new Date().toISOString(), msg: "opened" }] };
  await leader.save(incident, { isNew: true });
  incident.state = "resolved";
  incident.timeline.push({ ts: new Date().toISOString(), msg: "verified" });
  leader.save(incident);
  leader.appendAudit({ ts: new Date().toISOString(), type: "action",
    service: "payments", incident: id1, action: "rollback" });
  await leader.flush();
  // Follower never wrote anything, yet reads full trustworthy history.
  const seen = await follower.list(50);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].state, "resolved");
  assert.equal(seen[0].timeline.length, 2);
  assert.equal((await follower.get(id1)).service, "payments");
  const audit = await follower.auditList(10);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "rollback");
  assert.deepEqual(await follower.counts(), { total: 1, open: 0, actions: 1 });
});
test("incident store: retention trims index and audit stream", async () => {
  const store = new IncidentStore(new MemoryState(),
    { maxIncidents: 3, auditMax: 2 });
  for (let i = 0; i < 5; i++) {
    const id = await store.nextId();
    await store.save({ id, service: "orders", state: "resolved",
      timeline: [] }, { isNew: true });
    store.appendAudit({ ts: "t", type: "opened", incident: id });
  }
  await store.flush();
  assert.equal((await store.list(50)).length, 3);
  assert.equal((await store.auditList(50)).length, 2);
});

// ---------- fencing enforced downstream ----------
test("fencing: stale leader action rejected 409, chaos untouched", async () => {
  const svc = createService({ name: "payments", port: 18082, routes: [] });
  const port = await svc.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const post = (path, token, body = {}) => fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json",
      authorization: "Bearer test-admin-token-123456",
      ...(token !== undefined ? { "x-aegis-fencing-token": String(token) } : {}) },
    body: JSON.stringify(body),
  });
  try {
    // Leader token 5 injects, then resets.
    assert.equal((await post("/chaos", 5, { errorRate: 1 })).status, 200);
    assert.equal((await post("/chaos/reset", 5)).status, 200);
    // Partitioned ex-leader token 3 tries to act: rejected, no effect.
    const stale = await post("/chaos", 3, { errorRate: 1 });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error, "stale_fencing_token");
    assert.equal(svc.chaos.errorRate, 0, "stale action NOT executed");
    // Same leader retry (equal token) and newer leader both accepted.
    assert.equal((await post("/chaos/reset", 5)).status, 200);
    assert.equal((await post("/chaos/reset", 7)).status, 200);
    assert.equal((await post("/chaos/reset", 6)).status, 409);
    // Operator call without token still works (admin auth required).
    assert.equal((await post("/chaos/reset")).status, 200);
    assert.equal((await post("/chaos/reset", "abc")).status, 400);
  } finally { await svc.shutdown("test"); }
});
test("fenceCheck: monotonic high-water mark in shared state", async () => {
  const s = new MemoryState();
  assert.equal(await s.fenceCheck("aegis:fence:payments", 10), true);
  assert.equal(await s.fenceCheck("aegis:fence:payments", 9), false);
  assert.equal(await s.fenceCheck("aegis:fence:payments", 10), true);
  assert.equal(await s.fenceCheck("aegis:fence:payments", 11), true);
  assert.equal(await s.fenceCheck("aegis:fence:payments", 1.5), false);
});

// ---------- Redis TLS ----------
test("redis TLS: rediss options from env, plain redis has none", () => {
  const opts = tlsOptionsFromEnv(new URL("rediss://cache.example:6380"), {
    REDIS_TLS_CA: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----",
    REDIS_TLS_CERT: "-----BEGIN CERTIFICATE-----\nC\n-----END CERTIFICATE-----",
    REDIS_TLS_KEY: "-----BEGIN PRIVATE KEY-----\nK\n-----END PRIVATE KEY-----",
  });
  assert.equal(opts.servername, "cache.example");
  assert.equal(opts.rejectUnauthorized, true);
  assert.match(opts.ca, /BEGIN CERTIFICATE/);
  assert.match(opts.cert, /BEGIN CERTIFICATE/);
  assert.match(opts.key, /BEGIN PRIVATE KEY/);
  assert.equal(tlsOptionsFromEnv(new URL("redis://cache.example:6379"), {}), null);
  const insecure = tlsOptionsFromEnv(new URL("rediss://h:6380"),
    { REDIS_TLS_REJECT_UNAUTHORIZED: "0", REDIS_TLS_SERVERNAME: "other" });
  assert.equal(insecure.rejectUnauthorized, false);
  assert.equal(insecure.servername, "other");
});
test("redis TLS: connect uses TLS opts, AUTH+cmd over mock socket", async () => {
  let seenOpts = null; const writes = [];
  const replies = ["+OK\r\n", "*2\r\n$3\r\nfoo\r\n:42\r\n"];
  const connectImpl = (opts) => {
    seenOpts = opts;
    const sock = new EventEmitter();
    sock.write = (data) => {
      writes.push(data);
      const reply = replies[writes.length - 1];
      setImmediate(() => sock.emit("data", Buffer.from(reply)));
    };
    sock.end = () => {}; sock.destroy = () => {};
    setImmediate(() => sock.emit("connect"));
    return sock;
  };
  const redis = new RedisState("rediss://user:secret@cache.example:6380",
    { connectImpl, env: { REDIS_TLS_CA: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----" } });
  assert.equal(redis.useTls, true);
  const reply = await redis.lrange("aegis:audit:stream", 0, -1);
  assert.deepEqual(reply, ["foo", 42], "array RESP reply parsed");
  assert.equal(seenOpts.tls, true);
  assert.equal(seenOpts.host, "cache.example");
  assert.equal(seenOpts.port, 6380);
  assert.equal(seenOpts.servername, "cache.example");
  assert.match(seenOpts.ca, /BEGIN CERTIFICATE/);
  assert.match(writes[0], /AUTH/, "AUTH sent first over TLS");
  assert.match(writes[1], /LRANGE/);
});
test("resp parser: partial array/bulk waits, split chunks reassemble", () => {
  assert.equal(respParseAt(Buffer.from("*2\r\n$3\r\nfo")), null);
  assert.equal(respParseAt(Buffer.from("$5\r\nhel")), null);
  assert.deepEqual(
    respParseAt(Buffer.from("*2\r\n$3\r\nfoo\r\n$3\r\nbar\r\n")).value,
    ["foo", "bar"]);
});

// ---------- sliding-window rate limit ----------
test("sliding window: no fixed-window boundary burst, shared quota", async () => {
  const shared = new MemoryState();
  const r1 = new DistributedRateLimiter(shared, { scope: "gw", limit: 2, windowMs: 1000 });
  const r2 = new DistributedRateLimiter(shared, { scope: "gw", limit: 2, windowMs: 1000 });
  assert.equal((await r1.allow("ip", 900)).ok, true);
  assert.equal((await r2.allow("ip", 950)).ok, true);
  // Fixed window would reset at t=1000 and allow 2 more instantly.
  const denied = await r1.allow("ip", 1000);
  assert.equal(denied.ok, false, "sliding window still counts t=900/950");
  assert.ok(denied.retryAfterSec >= 1);
  assert.equal((await r2.allow("ip", 1901)).ok, true, "t=900 aged out");
  assert.equal((await r1.allow("ip", 1902)).ok, false, "950+1901 in window");
  assert.equal((await r1.allow("other", 1902)).ok, true);
});

// ---------- OTLP exporter ----------
test("otlp: batched export to mock collector, payload shape", async () => {
  const received = [];
  const collector = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      received.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200); res.end("{}");
    });
  });
  await new Promise((r) => collector.listen(0, r));
  const endpoint = `http://127.0.0.1:${collector.address().port}`;
  try {
    const exporter = new OtlpExporter({ endpoint, serviceName: "gateway",
      batchSize: 2, flushIntervalMs: 0,
      headers: parseOtlpHeaders("x-api-key=abc, x-tenant=t1") });
    configureTracing({ exporter });
    const ctx = { traceId: "a".repeat(32), spanId: "b".repeat(16),
                  parentSpanId: null, sampled: true };
    startSpan("gateway", "GET /slo", ctx, { requestId: "r1" }).end("ok", { status: 200 });
    assert.equal(received.length, 0, "below batch size: not sent yet");
    startSpan("gateway", "remediate payments", ctx, { incident: "inc-1" }).end("error");
    await flushSpans();
    assert.equal(received.length, 1, "batch flushed at batchSize");
    assert.equal(received[0].url, "/v1/traces");
    assert.equal(received[0].headers["x-api-key"], "abc");
    const rs = received[0].body.resourceSpans[0];
    assert.equal(rs.resource.attributes.find((a) => a.key === "service.name")
      .value.stringValue, "gateway");
    const spans = rs.scopeSpans[0].spans;
    assert.equal(spans.length, 2);
    assert.equal(spans[0].traceId, "a".repeat(32));
    assert.equal(spans[0].status.code, 1);
    assert.equal(spans[1].status.code, 2, "error span status");
    assert.ok(BigInt(spans[0].endTimeUnixNano) >= BigInt(spans[0].startTimeUnixNano));
    assert.equal(exporter.stats().exported, 2);
  } finally {
    configureTracing({ exporter: null });
    collector.close();
  }
});
test("otlp: collector failure drops batch, queue bounded drop-oldest", async () => {
  const failing = new OtlpExporter({ endpoint: "http://127.0.0.1:9",
    serviceName: "gateway", batchSize: 100, flushIntervalMs: 0,
    maxQueue: 2, timeoutMs: 500 });
  const span = (n) => ({ traceId: "a".repeat(32), spanId: "b".repeat(16),
    parentSpanId: null, name: n, status: "ok", startMs: 0, endMs: 1,
    attributes: {} });
  failing.enqueue(span("one")); failing.enqueue(span("two"));
  failing.enqueue(span("three")); // over bound: oldest dropped
  assert.equal(failing.stats().dropped, 1);
  assert.equal(failing.queue[0].name, "two");
  const result = await failing.flush(); // must not throw
  assert.equal(result.sent, 0);
  assert.equal(failing.stats().dropped, 3);
  const disabled = new OtlpExporter({ endpoint: "", flushIntervalMs: 0 });
  assert.equal(disabled.enqueue(span("x")), false);
  assert.deepEqual(await disabled.flush(), { sent: 0 });
});
