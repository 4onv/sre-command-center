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

const SERVICES = {
  orders: process.env.ORDERS_URL || "http://localhost:8081",
  payments: process.env.PAYMENTS_URL || "http://localhost:8082",
  inventory: process.env.INVENTORY_URL || "http://localhost:8083",
};
const CONTROLLER_URL = process.env.CONTROLLER_URL || "http://localhost:8084";
const PORT = Number(process.env.PORT) || 8080;
const startedAt = Date.now();
const counters = new Map();

const slo = new SloEngine(SERVICES);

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
  if (req.method === "OPTIONS") return sendJson(res, 204, {});

  try {
    if (p === "/" || p === "/dashboard") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(dashboardHtml());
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
        slo: slo.report(),
        alerts: slo.alertReport(),
      });
    }
    if (p === "/slo") return sendJson(res, 200, slo.report());
    if (p === "/alerts") return sendJson(res, 200, slo.alertReport());
    if (p === "/incidents") {
      try {
        const { status, json } = await fetchJson(`${CONTROLLER_URL}/incidents`);
        return sendJson(res, status, json || { incidents: [] });
      } catch {
        return sendJson(res, 200, { incidents: [], controller: "unreachable" });
      }
    }

    // Chaos controls: POST /chaos/:service[/reset|/kill]
    const chaosMatch = p.match(/^\/chaos\/(orders|payments|inventory)(\/reset|\/kill)?$/);
    if (chaosMatch && req.method === "POST") {
      const [, svc, action] = chaosMatch;
      const body = await readBody(req);
      try {
        const { status, json } = await fetchJson(`${SERVICES[svc]}/chaos${action || ""}`, {
          method: "POST", headers: { "content-type": "application/json" },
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
      try {
        const { status, json } = await fetchJson(target + url.search, {
          method: req.method,
          headers: { "content-type": "application/json" },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        record(`/api/${svc}`, status);
        return sendJson(res, status, json ?? { error: "bad_downstream_response" });
      } catch {
        record(`/api/${svc}`, 502);
        return sendJson(res, 502, { error: "service_unreachable", service: svc });
      }
    }

    return sendJson(res, 404, { error: "not_found", path: p });
  } catch (err) {
    return sendJson(res, 500, { error: String(err && err.message || err) });
  }
});

if (require.main === module) {
  slo.start();
  server.listen(PORT, () => console.log(`[gateway] listening on :${PORT}, dashboard at /dashboard`));
}
module.exports = { server, slo, SERVICES };
