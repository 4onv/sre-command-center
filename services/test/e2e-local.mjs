#!/usr/bin/env node
/**
 * Local end-to-end integration test (no Docker needed).
 *
 * Starts the real gateway, orders, payments, inventory and controller
 * as child processes, then proves the full loop:
 *   1. smoke: order + payment + inventory through the gateway
 *   2. load: baseline traffic, SLO report has real counters
 *   3. chaos: inject 100% errors into payments + traffic
 *      -> SLO burn alert FIRES (gateway /alerts history)
 *      -> controller auto-remediates (chaos reset) and VERIFIES health
 *      -> incident resolved, payments healthy again
 *   4. kill: POST /chaos/payments/kill exits the process
 *      -> supervisor respawns it (this mimics Compose
 *         `restart: unless-stopped` / k8s liveness restart locally;
 *         in Compose/k8s the platform does this, not the test)
 *      -> controller incident opened + resolved, service healthy
 *
 * Run: node services/test/e2e-local.mjs   (exit 0 = all assertions pass)
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// Dedicated test-only ports: the public sandbox uses 18080–18084.
// Node test discovery can execute both suites simultaneously.
const PORTS = { gateway: 28080, orders: 28081, payments: 28082, inventory: 28083, controller: 28084 };
const GW = `http://127.0.0.1:${PORTS.gateway}`;
const env = {
  ...process.env,
  AEGIS_BIND_HOST: "127.0.0.1",
  ORDERS_URL: `http://127.0.0.1:${PORTS.orders}`,
  PAYMENTS_URL: `http://127.0.0.1:${PORTS.payments}`,
  INVENTORY_URL: `http://127.0.0.1:${PORTS.inventory}`,
  CONTROLLER_URL: `http://127.0.0.1:${PORTS.controller}`,
  GATEWAY_URL: `http://127.0.0.1:${PORTS.gateway}`,
  SLO_POLL_MS: "500", SLO_WINDOW_MS: "120000",
  ALERT_ERROR_RATIO: "0.05", ALERT_MIN_REQUESTS: "10",
  POLL_MS: "500", REMEDIATE_DELAY_MS: "2000",
  AEGIS_ADMIN_TOKEN: "aegis-e2e-token-123456", ACTION_COOLDOWN_MS: "1000",
};

const children = new Map();
let shuttingDown = false;
function start(name) {
  const child = spawn(process.execPath, [path.join(ROOT, "services", name, "server.js")], {
    env: { ...env, PORT: String(PORTS[name]) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => process.stdout.write(`  [${name}] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`  [${name}] ${d}`));
  child.on("exit", (code) => {
    if (!shuttingDown && name !== "gateway" && name !== "controller") {
      console.log(`  [supervisor] ${name} exited (${code}) — respawning (mimics restart policy)`);
      setTimeout(() => { if (!shuttingDown) start(name); }, 500);
    }
  });
  children.set(name, child);
  return child;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(label, fn, timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await fn()) { console.log(`  ok: ${label} (${Date.now() - t0}ms)`); return; } }
    catch { /* retry */ }
    await sleep(400);
  }
  throw new Error(`TIMEOUT waiting for: ${label}`);
}
let passed = 0;
function assert(cond, label) {
  if (!cond) throw new Error(`ASSERT FAILED: ${label}`);
  passed++; console.log(`  ok: ${label}`);
}
async function j(pathname, opts) {
  const res = await fetch(GW + pathname, opts);
  let body = null;
  try { body = await res.json(); } catch {}
  return { status: res.status, body };
}
const AUTH = { authorization: "Bearer aegis-e2e-token-123456" };
const post = (pathname, body = {}) => j(pathname, {
  method: "POST",
  headers: { "content-type": "application/json",
             ...(pathname.startsWith("/chaos") ? AUTH : {}) },
  body: JSON.stringify(body),
});

async function main() {
  console.log("== starting services ==");
  for (const name of ["orders", "payments", "inventory", "controller", "gateway"]) start(name);
  await waitFor("gateway aggregate health ok", async () => (await j("/health")).status === 200);

  console.log("== 1. smoke through gateway ==");
  const order = await post("/api/orders", { sku: "SKU-100", qty: 1, customer: "e2e" });
  assert(order.status === 201 && order.body.id, "create order 201");
  const pay = await post("/api/payments", { amount: 499, orderId: order.body.id });
  assert(pay.status === 201 && pay.body.status === "charged", "charge payment 201");
  const inv = await j("/api/inventory/SKU-100");
  assert(inv.status === 200 && inv.body.qty > 0, "inventory lookup 200");
  const metrics = await (await fetch(`http://127.0.0.1:${PORTS.payments}/metrics`)).text();
  assert(metrics.includes('http_requests_total{service="payments"'), "payments /metrics is Prometheus format");

  console.log("== 2. baseline load ==");
  for (let i = 0; i < 15; i++) await post("/api/payments", { amount: 100 });
  await sleep(1200);
  const slo0 = await j("/slo");
  const paySlo0 = slo0.body.services.find((s) => s.service === "payments");
  assert(paySlo0.requests >= 10 && paySlo0.availability === 1, `SLO baseline: ${paySlo0.requests} req, 100% available`);

  const unauth = await j("/chaos/payments", { method: "POST",
    headers: { "content-type": "application/json" }, body: '{"errorRate":1}' });
  assert(unauth.status === 401, "unauthenticated chaos rejected 401");
  const traced = await fetch(GW + "/api/inventory/SKU-100", { headers:
    { traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01" } });
  assert(traced.headers.get("x-trace-id") === "a".repeat(32),
    "W3C traceparent propagated through gateway");
  const live = await j("/live"); const ready = await j("/ready");
  assert(live.status === 200 && ready.status === 200, "gateway /live + /ready distinct probes");
  console.log("== 3. chaos: 100% errors into payments ==");
  const chaos = await post("/chaos/payments", { errorRate: 1 });
  assert(chaos.body.active === true, "chaos injected");
  // Submit the fault traffic as a bounded burst so a slow runner does not
  // pace requests one-by-one past a correctly self-healed fault. Keep the
  // same real 5xx threshold and independent recovery assertions.
  const faultResponses = await Promise.all(Array.from({ length: 20 },
    () => post("/api/payments", { amount: 100 })));
  const errCount = faultResponses.filter(r => r.status >= 500).length;
  assert(errCount >= 15, `payments returning errors under chaos (${errCount}/20)`);
  await waitFor("SLO burn alert fires for payments", async () => {
    const a = await j("/alerts");
    return a.body.history.some((x) => x.service === "payments" && x.state === "firing");
  });
  await waitFor("controller incident resolved (auto-remediation verified)", async () => {
    const inc = await j("/incidents");
    return inc.body.incidents.some((i) => i.service === "payments" && i.state === "resolved");
  }, 45000);
  const after = await post("/api/payments", { amount: 100 });
  assert(after.status === 201, "payments healthy again after auto-remediation");
  const status = await j("/status");
  assert(status.body.services.payments.chaos.active === false, "chaos cleared by controller");

  console.log("== 4. kill payments process ==");
  await post("/chaos/payments/kill");
  await waitFor("payments down or recovering", async () => {
    const s = await j("/status");
    return s.body.services.payments.up === false || s.body.services.payments.uptimeSeconds < 5;
  }, 10000);
  await waitFor("payments back up after kill (restart policy)", async () => {
    const s = await j("/status");
    return s.body.services.payments.up === true;
  }, 30000);
  const pay2 = await post("/api/payments", { amount: 250 });
  assert(pay2.status === 201, "payments serving traffic after kill + restart");
  await waitFor("kill incident recorded + resolved by controller", async () => {
    const inc = await j("/incidents");
    return inc.body.incidents.some(
      (i) => i.service === "payments" && i.reason.startsWith("service_down") && i.state === "resolved");
  }, 45000);

  console.log(`\nALL E2E ASSERTIONS PASSED (${passed} asserts + waits)`);
}

main()
  .then(() => { shuttingDown = true; for (const c of children.values()) c.kill("SIGKILL"); process.exit(0); })
  .catch((err) => {
    console.error("\nE2E FAILED:", err.message);
    shuttingDown = true;
    for (const c of children.values()) c.kill("SIGKILL");
    process.exit(1);
  });
