// k6 load test for the Aegis live system.
//   k6 run tools/k6-load.js
//   BASE_URL=http://localhost:8080 k6 run --vus 20 --duration 60s tools/k6-load.js
// Thresholds encode the SLO: p95 < 500ms, error rate < 1% under load
// (chaos drills intentionally violate these — run without chaos for
// the pass/fail gate, with chaos to watch burn alerts fire).
import http from "k6/http";
import { check, sleep } from "k6";

export const options = {
  stages: [
    { duration: "15s", target: 10 },  // ramp
    { duration: "30s", target: 25 },  // sustained
    { duration: "15s", target: 0 },   // ramp down
  ],
  thresholds: {
    http_req_duration: ["p(95)<500"],
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
  },
};

const BASE = __ENV.BASE_URL || "http://localhost:8080";
const json = { headers: { "Content-Type": "application/json" } };

export default function () {
  const order = http.post(`${BASE}/api/orders`,
    JSON.stringify({ sku: "SKU-100", qty: 1, customer: "k6" }), json);
  check(order, { "order created": (r) => r.status === 201 });

  const pay = http.post(`${BASE}/api/payments`,
    JSON.stringify({ amount: 499, currency: "INR" }), json);
  check(pay, { "payment charged": (r) => r.status === 201 });

  const inv = http.get(`${BASE}/api/inventory/SKU-100`);
  check(inv, { "inventory ok": (r) => r.status === 200 });

  sleep(0.2);
}
