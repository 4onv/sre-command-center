"use strict";
/**
 * API gateway (port 8080).
 *   /api/orders|payments|inventory/*  proxied to the microservices
 *   GET  /health    aggregate health (503 when any downstream is down)
 *   GET  /metrics   gateway Prometheus metrics
 *   GET  /status    per-service health + chaos (dashboard source)
 *   GET  /slo       SLO/error-budget report from real /metrics polling
 *   GET  /alerts    active + historical SLO burn alerts
 *   GET  /incidents proxied from the remediation controller
 *   POST /chaos/:service[/reset|/kill]  chaos controls (dashboard/CI)
 *   GET  /dashboard live dashboard (live.html)
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { sendJson, readBody } = require("../shared/service");
const { SloEngine } = require("../shared/slo");
const { log, requestId, CircuitBreaker, validateConfig, rules,
        gracefulShutdown } = require("../shared/hardening");
const { createState } = require("../shared/state");
const { DistributedRateLimiter, isLocalProbe } = require("../shared/ratelimit");
const { Authenticator, downstreamAuthHeaders } = require("../shared/auth");
const { contextFromRequest, childContext, traceHeaders, startSpan } = require("../shared/tracing");

const SERVICES = {
  orders: process.env.ORDERS_URL || "http://localhost:8081",
  payments: process.env.PAYMENTS_URL || "http://localhost:8082",
  inventory: process.env.INVENTORY_URL || "http://localhost:8083",
};
const CONTROLLER_URL = process.env.CONTROLLER_URL || "http://localhost:8084";
const PORT = Number(process.env.PORT) || 8080;
validateConfig("gateway", [["PORT", PORT, rules.port],
  ["ORDERS_URL", SERVICES.orders, rules.url],
  ["PAYMENTS_URL", SERVICES.payments, rules.url],
  ["INVENTORY_URL", SERVICES.inventory, rules.url],
  ["CONTROLLER_URL", CONTROLLER_URL, rules.url],
  ["AEGIS_ADMIN_TOKEN", process.env.AEGIS_ADMIN_TOKEN || "", rules.token]]);
const adminToken = process.env.AEGIS_ADMIN_TOKEN || "";
if (!adminToken) log("error", "gateway", "AEGIS_ADMIN_TOKEN unset: chaos endpoints UNAUTHENTICATED (local dev only)");
const state = createState();
const authenticator = new Authenticator({ adminToken });
const rlCapacity = Number(process.env.RATE_LIMIT_CAPACITY || 1200);
const rlRefill = Number(process.env.RATE_LIMIT_REFILL_PER_SEC || 200);
const limiter = new DistributedRateLimiter(state, { scope: "gateway",
  limit: rlCapacity, windowMs: Math.max(1000, (rlCapacity / rlRefill) * 1000) });
const breakers = Object.fromEntries(Object.keys(SERVICES).map((n) => [n,
  new CircuitBreaker({ failureThreshold: Number(process.env.CB_FAILURE_THRESHOLD || 5),
    cooldownMs: Number(process.env.CB_COOLDOWN_MS || 10000) })]));
let draining = false;
const startedAt = Date.now();
const counters = new Map();

const slo = new SloEngine(SERVICES, { state });

function record(route, status) {
  const k = `${route}|${status}`;
  counters.set(k, (counters.get(k) || 0) + 1);
}

async function fetchJson(url, opts = {}, timeoutMs = 3000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

async function serviceStatus() {
  const out = {};
  for (const [name, base] of Object.entries(SERVICES)) {
    try {
      const { status, json } = await fetchJson(`${base}/health`, {}, 2000);
      out[name] = status === 200
        ? { up: true, ...json }
        : { up: false, status: "unhealthy", httpStatus: status };
    } catch {
      out[name] = { up: false, status: "down" };
    }
  }
  return out;
}

function dashboardHtml() {
  const candidates = [
    path.join(__dirname, "live.html"),
    path.join(__dirname, "..", "..", "live.html"),
    path.join(process.cwd(), "live.html"),
  ];
  for (const c of candidates) {
    try { return fs.readFileSync(c, "utf8"); } catch { /* try next */ }
  }
  return "<h1>live.html not found</h1><p>Run from the repo root or use the Docker image.</p>";
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  const rid = requestId(req);
  const traceCtx = contextFromRequest(req);
  const span = startSpan("gateway", `${req.method} ${p}`, traceCtx, { requestId: rid });
  res.setHeader("x-request-id", rid);
  for (const [k, v] of Object.entries(traceHeaders(traceCtx))) res.setHeader(k, v);
  res.on("finish", () => span.end(res.statusCode >= 500 ? "error" : "ok",
    { method: req.method, path: p, status: res.statusCode }));
  if (req.method === "OPTIONS") return sendJson(res, 204, {});
  if (!isLocalProbe(req.method, p)) {
    const rl = await limiter.allow(req.socket.remoteAddress || "unknown");
    if (!rl.ok) { res.setHeader("retry-after", String(rl.retryAfterSec));
      return sendJson(res, 429, { error: "rate_limited", requestId: rid }); }
  }

  try {
    if (p === "/" || p === "/dashboard") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(dashboardHtml());
    }
    if (p === "/live") return sendJson(res, 200, { status: "ok", service: "gateway", requestId: rid });
    if (p === "/ready") {
      // Ready = can serve (not draining). Downstream degradation is
      // reported via /health, not readiness, else one dead service
      // removes every gateway replica from rotation.
      return sendJson(res, draining ? 503 : 200,
        { status: draining ? "draining" : "ok", service: "gateway",
          stateBackend: state.kind, requestId: rid });
    }
    if (p === "/health") {
      const services = await serviceStatus();
      const allUp = Object.values(services).every((s) => s.up);
      return sendJson(res, allUp ? 200 : 503, {
        status: allUp ? "ok" : "degraded", service: "gateway",
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000), services,
      });
    }
    if (p === "/metrics") {
      const lines = ["# HELP http_requests_total Gateway requests by route/status.",
                     "# TYPE http_requests_total counter"];
      for (const [k, v] of [...counters.entries()].sort()) {
        const [route, status] = k.split("|");
        lines.push(`http_requests_total{service="gateway",route="${route}",status="${status}"} ${v}`);
      }
      lines.push(`aegis_up{service="gateway"} 1`);
      // SLO gauges so Prometheus/Grafana can graph burn rate directly.
      for (const s of slo.report().services) {
        if (s.burnRate !== null) lines.push(`aegis_slo_burn_rate{service="${s.service}"} ${s.burnRate.toFixed(3)}`);
        if (s.availability !== null) lines.push(`aegis_slo_availability{service="${s.service}"} ${s.availability.toFixed(5)}`);
        if (s.budgetRemainingPct !== null) lines.push(`aegis_error_budget_remaining_pct{service="${s.service}"} ${s.budgetRemainingPct.toFixed(1)}`);
      }
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      return res.end(lines.join("\n") + "\n");
    }
    if (p === "/status") {
      return sendJson(res, 200, {
        gateway: { up: true, uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) },
        services: await serviceStatus(),
        slo: await slo.reportShared(),
        alerts: await slo.alertReportShared(), circuitBreakers: Object.fromEntries(Object.entries(breakers).map(([n,b])=>[n,b.snapshot()])), stateBackend: state.kind,
      });
    }
    if (p === "/slo") return sendJson(res, 200, await slo.reportShared());
    if (p === "/alerts") return sendJson(res, 200, await slo.alertReportShared());
    if (p === "/incidents") {
      try {
        const { status, json } = await fetchJson(`${CONTROLLER_URL}/incidents`,
          { headers: { ...downstreamAuthHeaders(req, adminToken),
                       ...traceHeaders(childContext(traceCtx)), "x-request-id": rid } });
        return sendJson(res, status, json || { incidents: [] });
      } catch {
        return sendJson(res, 200, { incidents: [], controller: "unreachable" });
      }
    }

    // Chaos controls: POST /chaos/:service[/reset|/kill]
    const chaosMatch = p.match(/^\/chaos\/(orders|payments|inventory)(\/reset|\/kill)?$/);
    if (chaosMatch && req.method === "POST") {
      const auth = await authenticator.verify(req);
      if (!auth.ok) {
        log("error", "gateway", "unauthorized chaos attempt",
          { requestId: rid, path: p, trace_id: traceCtx.traceId, reason: auth.error });
        return sendJson(res, 401, { error: "unauthorized", requestId: rid });
      }
      const [, svc, action] = chaosMatch;
      const body = await readBody(req);
      try {
        const { status, json } = await fetchJson(`${SERVICES[svc]}/chaos${action || ""}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-request-id": rid,
                     ...traceHeaders(childContext(traceCtx)),
                     ...downstreamAuthHeaders(req, adminToken) },
          body: JSON.stringify(body),
        });
        return sendJson(res, status, json);
      } catch {
        return sendJson(res, 502, { error: "service_unreachable", service: svc });
      }
    }

    // Business proxy: /api/<service>/...
    const apiMatch = p.match(/^\/api\/(orders|payments|inventory)(\/.*)?$/);
    if (apiMatch) {
      const [, svc, rest] = apiMatch;
      // /api/orders -> /orders ; /api/orders/ord-1 -> /orders/ord-1
      const target = `${SERVICES[svc]}/${svc}${rest || ""}`;
      const body = req.method === "POST" ? await readBody(req) : undefined;
      if (!breakers[svc].canRequest()) {
        record(`/api/${svc}`, 503);
        return sendJson(res, 503, { error: "circuit_open", service: svc, requestId: rid });
      }
      try {
        const { status, json } = await fetchJson(target + url.search, {
          method: req.method,
          headers: { "content-type": "application/json", "x-request-id": rid,
                     ...traceHeaders(childContext(traceCtx)) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        // Breaker trips on unreachable/timeout only. A downstream
        // HTTP 500 is an SLO/burn-rate signal for the controller,
        // not a reason to stop sending the traffic that proves
        // recovery (that delayed healing in e2e).
        breakers[svc].onSuccess();
        record(`/api/${svc}`, status);
        return sendJson(res, status, json ?? { error: "bad_downstream_response" });
      } catch {
        breakers[svc].onFailure();
        record(`/api/${svc}`, 502);
        return sendJson(res, 502, { error: "service_unreachable", service: svc, requestId: rid });
      }
    }

    return sendJson(res, 404, { error: "not_found", path: p });
  } catch (err) {
    return sendJson(res, 500, { error: String(err && err.message || err) });
  }
});

const drain = gracefulShutdown(server, { service: "gateway",
  onShutdown: () => { draining = true; slo.stop(); } });
if (require.main === module) {
  slo.start();
  server.listen(PORT, ...(process.env.AEGIS_BIND_HOST ? [process.env.AEGIS_BIND_HOST] : []), () => log("info", "gateway", "listening",
    { port: PORT, auth: Boolean(adminToken), stateBackend: state.kind }));
}
module.exports = { server, slo, SERVICES, breakers, state, shutdown: drain.shutdown };
