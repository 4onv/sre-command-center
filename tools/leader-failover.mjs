#!/usr/bin/env node
/** Real Redis + real service processes; no mocked lease or incident store.
 * Requires a fresh, dedicated loopback Redis instance.
 * AEGIS_FAILOVER_REDIS_URL=redis://127.0.0.1:16379 node tools/leader-failover.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { RedisState } = require("../services/shared/state.js");
const redisUrl = new URL(process.env.AEGIS_FAILOVER_REDIS_URL || "redis://127.0.0.1:16379");
assert.equal(redisUrl.hostname, "127.0.0.1", "Use a dedicated loopback Redis instance");
const redis = new RedisState(redisUrl.href);
assert.equal(await redis.healthy(), true, "Redis must be available");
assert.equal(await redis._cmd(["DBSIZE"]), 0, "Use an empty, dedicated Redis DB; no data will be deleted");
const token = randomUUID();
const children = new Map();
const logs = new Map();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(label, fn, timeout = 20000) {
  const until = performance.now() + timeout;
  while (performance.now() < until) {
    try { const value = await fn(); if (value) return value; } catch {}
    await delay(80);
  }
  throw new Error("TIMEOUT: " + label);
}
async function port() {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const p = s.address().port;
  await new Promise(resolve => s.close(resolve));
  return p;
}
const names = ["orders", "payments", "inventory", "gateway", "leader-a", "leader-b"];
const ports = {};
for (const name of names) {
  do { ports[name] = await port(); } while (Object.entries(ports).some(([k, v]) => k !== name && v === ports[name]));
}
const base = name => `http://127.0.0.1:${ports[name]}`;
const env = { ...process.env, AEGIS_BIND_HOST: "127.0.0.1", REDIS_URL: redisUrl.href,
  AEGIS_ADMIN_TOKEN: token, DOCKER_SOCKET: "", AUDIT_LOG: "", FREEZE_WINDOWS: "",
  ORDERS_URL: base("orders"), PAYMENTS_URL: base("payments"), INVENTORY_URL: base("inventory"),
  GATEWAY_URL: base("gateway"), CONTROLLER_URL: base("leader-a"),
  LEADER_LEASE_MS: "1800", POLL_MS: "150", REMEDIATE_DELAY_MS: "800",
  VERIFY_INTERVAL_MS: "3000", VERIFY_TIMEOUT_MS: "12000", ACTION_COOLDOWN_MS: "500",
  MAX_ACTIONS_PER_HOUR: "5", SLO_POLL_MS: "500" };
function start(name) {
  const service = name.startsWith("leader-") ? "controller" : name;
  const child = spawn(process.execPath, [fileURLToPath(new URL(`../services/${service}/server.js`, import.meta.url))],
    { env: { ...env, PORT: String(ports[name]) }, stdio: ["ignore", "pipe", "pipe"] });
  children.set(name, child);
  logs.set(name, "");
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", data => logs.set(name, (logs.get(name) + data).slice(-12000)));
  }
}
async function stop(name, signal = "SIGTERM") {
  const child = children.get(name);
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill(signal);
  const timer = setTimeout(() => child.kill("SIGKILL"), 3500);
  try { await exited; } finally { clearTimeout(timer); }
}
async function request(name, path, body) {
  const response = await fetch(base(name) + path, {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(2000) });
  return { code: response.status, body: await response.json() };
}
const report = async (name, endpoint) => (await request(name, endpoint)).body;
const actions = r => r.audit.filter(x => x.type === "action" && x.service === "payments");
const incidents = r => r.incidents.filter(x => x.service === "payments");

try {
  for (const name of names.slice(0,4)) start(name);
  await waitFor("all service processes healthy", async () => (await request("gateway", "/health")).code === 200);
  start("leader-a");
  const first = await waitFor("first controller elected", async () => {
    const leader = (await report("leader-a", "/health")).leader;
    return leader?.leader && leader.backend === "redis" && leader;
  });
  start("leader-b");
  await waitFor("real follower", async () => (await report("leader-b", "/health")).leader?.leader === false);
  assert.equal((await request("gateway", "/api/payments", { amount: 17 })).code, 201);
  assert.equal((await request("gateway", "/chaos/payments", { errorRate: 1 })).body.active, true);
  assert.equal((await request("payments", "/payments", { amount: 18 })).code, 500);
  // Capture the already-durable incident via the follower, after the actual
  // reset but before the first leader's two verification probes can pass.
  const pending = await waitFor("reset sent, original incident still open", async () => {
    const p = incidents(await report("leader-b", "/incidents"))[0];
    const h = await report("payments", "/health");
    return p?.state === "remediating" && p.timeline.some(t => t.msg.includes("fault reset sent"))
      && !h.chaos.active && p;
  });
  assert.equal(actions(await report("leader-b", "/audit")).length, 1);
  const started = performance.now();
  await stop("leader-a", "SIGKILL"); // no graceful lease release
  const second = await waitFor("follower took over after crashed leader", async () => {
    const leader = (await report("leader-b", "/health")).leader;
    return leader?.leader && leader;
  });
  assert.notEqual(first.id, second.id);
  assert(second.fencingToken > first.fencingToken, "takeover must increase fencing token");
  await waitFor("same incident resolved by new leader", async () => {
    const seen = incidents(await report("leader-b", "/incidents"));
    return seen.length === 1 && seen[0].id === pending.id && seen[0].state === "resolved";
  });
  const audit = await report("leader-b", "/audit");
  assert.equal(actions(audit).length, 1, "no second corrective write after takeover");
  // A slow runner can legitimately expire and reacquire the lease.
  // Require the surviving controller identity and an authoritative term
  // no older than the first takeover, not a particular term number.
  const resolved = audit.audit.filter(e => e.type === "resolved" && e.incident === pending.id);
  assert.equal(resolved.length, 1, "one resolution for the original incident");
  assert.equal(resolved[0].leaderId, second.id, "resolution must be attributed to the surviving controller");
  assert(Number.isSafeInteger(resolved[0].fencingToken) && resolved[0].fencingToken >= second.fencingToken,
    "resolution must use the takeover term or a later term");
  const charge = await request("gateway", "/api/payments", { amount: 19 });
  assert.equal(charge.code, 201);
  assert.equal(charge.body.status, "charged");
  assert.equal(charge.body.amount, 19);
  console.log(`PASS: ${pending.id} recovered across SIGKILL; fence ${first.fencingToken} -> ${resolved[0].fencingToken}; 1 action; independent payment 201; elapsed ${Math.round(performance.now()-started)}ms (synthetic lab)`);
  // A different fault after recovery must get a different incident, not
  // overwrite the recovered one or accidentally reuse a stale local flag.
  assert.equal((await request("gateway", "/chaos/payments", { errorRate: 1 })).body.active, true);
  const next = await waitFor("fresh fault resolved with a new incident", async () => {
    const seen = incidents(await report("leader-b", "/incidents"));
    return seen.length === 2 && seen.every(i => i.state === "resolved")
      && seen.find(i => i.id !== pending.id);
  });
  const laterAudit = await report("leader-b", "/audit");
  assert.equal(actions(laterAudit).length, 2);
  const newActions = actions(laterAudit).filter(e => e.incident === next.id);
  assert.equal(newActions.length, 1);
  assert.equal(newActions[0].leaderId, second.id);
  assert(Number.isSafeInteger(newActions[0].fencingToken) && newActions[0].fencingToken >= resolved[0].fencingToken,
    "new action cannot use a stale fencing term");
  assert.equal((await request("gateway", "/api/payments", { amount: 20 })).code, 201);
  console.log(`PASS: new fault ${next.id} resolved separately; total actions 2; payment 201`);
} catch (error) {
  console.error(error);
  for (const [name, log] of logs) console.error(name + ":\n" + log);
  process.exitCode = 1;
} finally {
  await Promise.all(names.map(name => stop(name)));
}
