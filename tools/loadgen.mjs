#!/usr/bin/env node
/**
 * Load generator for the AegisOps live system.
 *   node tools/loadgen.mjs [--url http://localhost:8080] [--rps 20] [--seconds 10]
 * Sends a realistic mix through the gateway: create order, charge
 * payment, check/reserve inventory. Prints a JSON summary; exit 0
 * unless every request failed to connect.
 */
const args = Object.fromEntries(
  process.argv.slice(2).join(" ").split("--").filter(Boolean)
    .map((s) => { const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ")]; }),
);
const BASE = (args.url || process.env.GATEWAY_URL || "http://localhost:8080").replace(/\/$/, "");
const RPS = Number(args.rps || 20);
const SECONDS = Number(args.seconds || 10);

const calls = [
  () => fetch(`${BASE}/api/orders`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sku: "SKU-100", qty: 1, customer: "loadgen" }) }),
  () => fetch(`${BASE}/api/payments`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: 499, currency: "INR" }) }),
  () => fetch(`${BASE}/api/inventory/SKU-100`),
  () => fetch(`${BASE}/api/inventory/SKU-200/reserve`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ qty: 1 }) }),
];

const stats = { sent: 0, ok: 0, errors: 0, byStatus: {} };
const started = Date.now();
const intervalMs = Math.max(1, 1000 / RPS);
let i = 0;
const pending = [];

while (Date.now() - started < SECONDS * 1000) {
  const call = calls[i++ % calls.length];
  stats.sent++;
  pending.push(call()
    .then((res) => {
      stats.byStatus[res.status] = (stats.byStatus[res.status] || 0) + 1;
      if (res.status < 500) stats.ok++; else stats.errors++;
      return res.text();
    })
    .catch(() => { stats.errors++; stats.byStatus.network = (stats.byStatus.network || 0) + 1; }));
  await new Promise((r) => setTimeout(r, intervalMs));
}
await Promise.allSettled(pending);
const elapsed = (Date.now() - started) / 1000;
console.log(JSON.stringify({
  url: BASE, rps: RPS, seconds: SECONDS, elapsedSeconds: Number(elapsed.toFixed(1)),
  ...stats, achievedRps: Number((stats.sent / elapsed).toFixed(1)),
}, null, 2));
process.exit(stats.ok > 0 ? 0 : 1);
