import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { evaluatePolicy, inFreezeWindow, parseFreezeWindows } =
  require("../controller/policy.js");
const { parseRequestCounters } = require("../shared/slo.js");

const base = {
  up: true, chaos: { errorRate: 1, latencyMs: 0, active: true },
  budgetRemainingPct: 80, activeRemediations: 0, fleetSize: 3,
  actionsLastHour: 0, now: new Date("2026-12-26T12:00:00"),
};

test("healthy service: no action", () => {
  const d = evaluatePolicy({ ...base, chaos: { errorRate: 0, latencyMs: 0 } });
  assert.equal(d.action, "none");
});

test("harmful fault + healthy budget: least-invasive reset", () => {
  assert.equal(evaluatePolicy(base).action, "reset_fault");
});

test("harmful fault + critical budget: escalate to rollback", () => {
  const d = evaluatePolicy({ ...base, budgetRemainingPct: 4 });
  assert.equal(d.action, "rollback");
  assert.match(d.reason, /error budget critical/);
});

test("service down: restart", () => {
  assert.equal(evaluatePolicy({ ...base, up: false }).action, "restart");
});

test("freeze window defers non-critical reset", () => {
  const d = evaluatePolicy({ ...base,
    now: new Date("2026-12-26T23:30:00"),
    config: { freezeWindows: parseFreezeWindows("22:00-06:00") } });
  assert.equal(d.action, "defer_freeze");
});

test("freeze window does not block restart of down service", () => {
  const d = evaluatePolicy({ ...base, up: false,
    now: new Date("2026-12-26T23:30:00"),
    config: { freezeWindows: parseFreezeWindows("22:00-06:00") } });
  assert.equal(d.action, "restart");
});

test("blast radius cap pages a human", () => {
  const d = evaluatePolicy({ ...base, activeRemediations: 1 });
  assert.equal(d.action, "page_human");
  assert.match(d.reason, /blast radius/);
});

test("flap damping pages a human after repeated actions", () => {
  const d = evaluatePolicy({ ...base, actionsLastHour: 5 });
  assert.equal(d.action, "page_human");
  assert.match(d.reason, /flap damping/);
});

test("freeze window wraps midnight", () => {
  const w = parseFreezeWindows("22:00-06:00");
  assert.equal(inFreezeWindow(new Date("2026-12-26T03:00:00"), w), true);
  assert.equal(inFreezeWindow(new Date("2026-12-26T12:00:00"), w), false);
});

test("unknown budget (null) does not escalate", () => {
  assert.equal(evaluatePolicy({ ...base, budgetRemainingPct: null }).action, "reset_fault");
});

test("parseRequestCounters sums totals/errors/uptime", () => {
  const text = [
    'http_requests_total{service="payments",route="POST /payments",status="201"} 10',
    'http_requests_total{service="payments",route="POST /payments",status="500"} 4',
    'aegis_uptime_seconds{service="payments"} 42',
  ].join("\n");
  assert.deepEqual(parseRequestCounters(text), { total: 14, errors: 4, uptimeSeconds: 42 });
});
