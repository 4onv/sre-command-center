"use strict";
/**
 * Shared microservice factory for the AegisOps live system (v4).
 * Zero dependencies: Node's built-in http only, so the same code runs
 * locally, in Docker Compose, and in Kubernetes unchanged.
 *
 * Every service exposes:
 *   GET  /health        liveness + chaos state (JSON)
 *   GET  /ready         readiness (JSON)
 *   GET  /metrics       Prometheus text exposition format
 *   GET  /chaos         current chaos state
 *   POST /chaos         {latencyMs, errorRate, durationMs} inject faults
 *   POST /chaos/reset   clear all injected faults
 *   POST /chaos/kill    exit the process (compose/k8s restarts it)
 * Business routes are supplied by each service and are the only routes
 * chaos faults apply to (health/metrics/chaos always stay reachable so
 * the controller can observe and remediate).
 */
const http = require("node:http");

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createService({ name, port, routes }) {
  const startedAt = Date.now();
  const chaos = { latencyMs: 0, errorRate: 0, until: 0 };
  // metrics: key `${route}|${status}` -> count ; duration sum/count per route
  const counters = new Map();
  const durations = new Map();

  function chaosActive() {
    if (chaos.until && Date.now() > chaos.until) {
      chaos.latencyMs = 0; chaos.errorRate = 0; chaos.until = 0;
    }
    return chaos.latencyMs > 0 || chaos.errorRate > 0;
  }

  function record(route, status, ms) {
    const k = `${route}|${status}`;
    counters.set(k, (counters.get(k) || 0) + 1);
    const d = durations.get(route) || { sum: 0, count: 0 };
    d.sum += ms; d.count += 1;
    durations.set(route, d);
  }

  function metricsText() {
    const lines = [
      "# HELP http_requests_total Total HTTP requests by route and status.",
      "# TYPE http_requests_total counter",
    ];
    for (const [k, v] of [...counters.entries()].sort()) {
      const [route, status] = k.split("|");
      lines.push(`http_requests_total{service="${name}",route="${route}",status="${status}"} ${v}`);
    }
    lines.push(
      "# HELP http_request_duration_ms_sum Sum of request durations in ms.",
      "# TYPE http_request_duration_ms_sum counter",
    );
    for (const [route, d] of [...durations.entries()].sort()) {
      lines.push(`http_request_duration_ms_sum{service="${name}",route="${route}"} ${d.sum.toFixed(1)}`);
      lines.push(`http_request_duration_ms_count{service="${name}",route="${route}"} ${d.count}`);
    }
    chaosActive();
    lines.push(
      "# HELP aegis_chaos_error_rate Injected error rate (0-1).",
      "# TYPE aegis_chaos_error_rate gauge",
      `aegis_chaos_error_rate{service="${name}"} ${chaos.errorRate}`,
      "# HELP aegis_chaos_latency_ms Injected latency in ms.",
      "# TYPE aegis_chaos_latency_ms gauge",
      `aegis_chaos_latency_ms{service="${name}"} ${chaos.latencyMs}`,
      "# HELP aegis_up Service is up (1).",
      "# TYPE aegis_up gauge",
      `aegis_up{service="${name}"} 1`,
      "# HELP aegis_uptime_seconds Seconds since process start.",
      "# TYPE aegis_uptime_seconds gauge",
      `aegis_uptime_seconds{service="${name}"} ${((Date.now() - startedAt) / 1000).toFixed(0)}`,
    );
    return lines.join("\n") + "\n";
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    const t0 = Date.now();
    if (req.method === "OPTIONS") return sendJson(res, 204, {});

    // ---- platform endpoints (never chaos-affected) ----
    if (path === "/health" || path === "/ready") {
      chaosActive();
      return sendJson(res, 200, {
        status: "ok", service: name,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        chaos: { latencyMs: chaos.latencyMs, errorRate: chaos.errorRate, active: chaosActive() },
      });
    }
    if (path === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      return res.end(metricsText());
    }
    if (path === "/chaos" && req.method === "GET") {
      chaosActive();
      return sendJson(res, 200, { service: name, ...chaos, active: chaosActive() });
    }
    if (path === "/chaos" && req.method === "POST") {
      const body = await readBody(req);
      chaos.latencyMs = Math.max(0, Math.min(10000, Number(body.latencyMs) || 0));
      chaos.errorRate = Math.max(0, Math.min(1, Number(body.errorRate) || 0));
      chaos.until = body.durationMs ? Date.now() + Number(body.durationMs) : 0;
      console.log(`[${name}] chaos injected latency=${chaos.latencyMs}ms errorRate=${chaos.errorRate}`);
      return sendJson(res, 200, { service: name, ...chaos, active: chaosActive() });
    }
    if (path === "/chaos/reset" && req.method === "POST") {
      chaos.latencyMs = 0; chaos.errorRate = 0; chaos.until = 0;
      console.log(`[${name}] chaos reset`);
      return sendJson(res, 200, { service: name, ...chaos, active: false });
    }
    if (path === "/chaos/kill" && req.method === "POST") {
      if (process.env.ALLOW_KILL === "0") return sendJson(res, 403, { error: "kill disabled" });
      sendJson(res, 200, { service: name, killing: true });
      console.log(`[${name}] chaos kill: exiting process`);
      setTimeout(() => process.exit(1), 100);
      return;
    }

    // ---- business routes (chaos applies) ----
    const route = routes.find((r) => r.method === req.method && r.pattern.test(path));
    const routeLabel = route ? route.label : "not_found";
    chaosActive();
    if (chaos.latencyMs > 0) await sleep(chaos.latencyMs);
    if (chaos.errorRate > 0 && Math.random() < chaos.errorRate) {
      record(routeLabel, 500, Date.now() - t0);
      return sendJson(res, 500, { error: "chaos_injected_error", service: name });
    }
    if (!route) {
      record(routeLabel, 404, Date.now() - t0);
      return sendJson(res, 404, { error: "not_found", service: name, path });
    }
    try {
      const body = req.method === "POST" ? await readBody(req) : {};
      const match = path.match(route.pattern);
      const { status, json } = await route.handler({ body, params: match.groups || {}, query: url.searchParams });
      record(routeLabel, status, Date.now() - t0);
      return sendJson(res, status, json);
    } catch (err) {
      record(routeLabel, 500, Date.now() - t0);
      return sendJson(res, 500, { error: String(err && err.message || err), service: name });
    }
  });

  return {
    server, chaos, counters,
    listen(p = port) {
      return new Promise((resolve) => server.listen(p, () => {
        console.log(`[${name}] listening on :${server.address().port}`);
        resolve(server.address().port);
      }));
    },
  };
}

module.exports = { createService, sendJson, readBody, sleep };
