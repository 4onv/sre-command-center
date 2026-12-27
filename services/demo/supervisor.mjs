/**
 * Aegis hosted demo facade. Starts the real local service stack.
 * No Docker socket, Kubernetes credentials, real payment integrations,
 * or arbitrary public proxy routes. Only a bounded synthetic scenario.
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { findVerifiedReset } from "./evidence.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const demoToken = process.env.DEMO_ACCESS_TOKEN || "";
if (demoToken.length < 24) throw new Error("DEMO_ACCESS_TOKEN must be a random secret of at least 24 characters");
const publicPort = Number(process.env.PORT || 10000);
const bindHost = process.env.DEMO_BIND_HOST || "0.0.0.0";
const names = ["orders", "payments", "inventory", "controller", "gateway"];
const ports = { gateway: 18080, orders: 18081, payments: 18082, inventory: 18083, controller: 18084 };
if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535 ||
    Object.values(ports).includes(publicPort) || !["0.0.0.0", "127.0.0.1"].includes(bindHost)) {
  throw new Error("Invalid public port or bind host");
}
const URLs = Object.fromEntries(names.map((name) => [name, `http://127.0.0.1:${ports[name]}`]));
const internalToken = randomBytes(32).toString("base64url");
const tokenDigest = createHash("sha256").update(demoToken).digest();
const auth = Object.freeze({ authorization: "Bearer " + internalToken });
const env = Object.freeze({
  // Intentionally do NOT inherit provider credentials or any cloud/Redis config.
  PATH: process.env.PATH || "", LANG: "C.UTF-8", TZ: "UTC", NODE_ENV: "production",
  AEGIS_BIND_HOST: "127.0.0.1", AEGIS_ADMIN_TOKEN: internalToken, ALLOW_KILL: "0",
  REDIS_URL: "", DOCKER_SOCKET: "", AUDIT_LOG: "",
  ORDERS_URL: URLs.orders, PAYMENTS_URL: URLs.payments, INVENTORY_URL: URLs.inventory,
  CONTROLLER_URL: URLs.controller, GATEWAY_URL: URLs.gateway,
  SLO_POLL_MS: "1000", SLO_WINDOW_MS: "30000", ALERT_ERROR_RATIO: "0.05",
  ALERT_MIN_REQUESTS: "10", POLL_MS: "1000", REMEDIATE_DELAY_MS: "5000",
  ACTION_COOLDOWN_MS: "10000", CB_COOLDOWN_MS: "3000",
  INCIDENT_RETENTION: "30", AUDIT_RETENTION: "100",
});
const children = new Map();
let closing = false;
let facade;
let stopping;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function launch() {
  for (const name of names) {
    const child = spawn(process.execPath, ["--max-old-space-size=64",
      path.join(root, "services", name, "server.js")], {
      cwd: root, env: { ...env, PORT: String(ports[name]) }, stdio: ["ignore", "ignore", "pipe"],
    });
    children.set(name, child);
    // Avoid logging raw downstream responses or secrets. Exiting child is
    // a sandbox failure, not a reason to silently simulate healthy state.
    child.stderr.on("data", () => {});
    child.on("error", () => { if (!closing) void stop(1); });
    child.on("exit", () => { if (!closing) { console.error(`Aegis demo: ${name} exited`); void stop(1); } });
  }
}

async function stop(code = 0) {
  if (stopping) return stopping;
  closing = true;
  stopping = (async () => {
    clearTimeout(refreshTimer);
    facade?.close();
    facade?.closeAllConnections?.();
    for (const child of children.values()) if (child.exitCode === null) child.kill("SIGTERM");
    await sleep(1000);
    for (const child of children.values()) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    process.exit(code);
  })();
  return stopping;
}
process.once("SIGTERM", () => { void stop(); });
process.once("SIGINT", () => { void stop(); });

async function request(service, pathname, { method = "GET", body, deadline = Date.now()+5000 } = {}) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("deadline");
  // Both URL and path come only from constant internal call sites.
  const response = await fetch(URLs[service] + pathname, {
    method, redirect: "error",
    headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(Math.max(1, Math.min(remaining, 5000))),
  });
  return { status: response.status, data: await response.json() };
}
function invariant(ok, code) {
  if (!ok) throw new Error(code);
}
const scenario = {
  id: null, state: "idle", startedAt: null, finishedAt: null, events: [], evidence: null,
};
let ready = false;
let cached = { ready: false, services: [], slo: [], incident: null, fetchedAt: null };
const recent = [];
let runs = 0;
const COOLDOWN_MS = 60000;
const MAX_HOURLY = 4;
const MAX_BOOT = 20;
function cooldownRemaining() {
  return recent.length ? Math.max(0, COOLDOWN_MS - (Date.now() - recent.at(-1))) : 0;
}
const pruneRecent = () => { while (recent.length && recent[0] < Date.now()-3600000) recent.shift(); };
function event(stage, details = {}) {
  scenario.events.push({ stage, at: new Date().toISOString(), ...details });
}
function safeMetric(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
const safeId = (value) => typeof value === "string" && /^[\w-]{1,64}$/.test(value) ? value : null;
async function snapshot() {
  try {
    const [g, c] = await Promise.all([request("gateway", "/status"), request("controller", "/health")]);
    const status = g.data;
    const services = names.slice(0, 3).map((name) => ({
      name, up: status.services?.[name]?.up === true,
      injectedFault: status.services?.[name]?.chaos?.active === true,
    }));
    ready = g.status === 200 && c.status === 200 && services.every((s) => s.up);
    cached = {
      ready, fetchedAt: new Date().toISOString(), services,
      slo: (status.slo?.services || []).filter((s) => names.slice(0,3).includes(s.service)).map((s) => ({
        service: s.service, requests: safeMetric(s.requests), errors: safeMetric(s.errors),
        availability: safeMetric(s.availability), burnRate: safeMetric(s.burnRate),
      })),
      alertActive: (status.alerts?.active || []).some((a) => a.service === "payments"),
      incidentCount: safeMetric(c.data.openIncidents),
    };
  } catch {
    ready = false;
    cached = { ready: false, services: [], slo: [], incident: null, fetchedAt: new Date().toISOString() };
  }
}
async function refreshLoop() {
  await snapshot();
  if (!closing) {
    refreshTimer = setTimeout(refreshLoop, 3000);
  }
}
let refreshTimer;
async function waitFor(label, deadline, fn, pause = 1000) {
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch { /* transient local request or dependency failure */ }
    await sleep(Math.min(pause, Math.max(0, deadline - Date.now())));
  }
  throw new Error(label);
}

async function runScenario() {
  const deadline = Date.now() + 90000;
  const started = Date.now();
  const req = (service, pathname, opts) => request(service, pathname, { ...opts, deadline });
  const pay = () => req("gateway", "/api/payments", { method: "POST", body: { amount: 100, currency: "INR" } });
  try {
    const previous = await req("controller", "/incidents");
    invariant(previous.status === 200 && Array.isArray(previous.data.incidents), "incident_source_unavailable");
    const priorIds = new Set(previous.data.incidents.map((i) => i.id));
    const baseline = await req("gateway", "/alerts");
    invariant(baseline.status === 200 && !baseline.data.active?.some((a) => a.service === "payments"), "previous_alert_active");
    let successes = 0;
    for (let i = 0; i < 16; i++) {
      const p = await pay();
      if (p.status === 201 && p.data.status === "charged") successes++;
    }
    invariant(successes === 16, "baseline_failed");
    event("healthy_baseline", { successfulSyntheticPayments: successes });
    // Give the real SLO sampler a moment to observe the healthy baseline.
    await sleep(1500);
    const faultStarted = Date.now();
    const faultDurationMs = 20000;
    const fault = await req("gateway", "/chaos/payments", {
      method: "POST", body: { errorRate: 1, durationMs: faultDurationMs },
    });
    invariant(fault.status === 200 && fault.data.active === true, "fault_injection_failed");
    event("bounded_fault_injected", { durationLimitSeconds: 20 });
    let errors = 0;
    for (let i = 0; i < 20; i++) {
      const p = await pay();
      if (p.status >= 500) errors++;
    }
    invariant(errors >= 5, "insufficient_failed_requests");
    event("failed_synthetic_requests", { failures: errors, requests: 20 });
    const alert = await waitFor("alert_not_observed", deadline, async () => {
      const r = await req("gateway", "/alerts");
      return r.data.history?.find((a) => a.service === "payments" && a.state === "firing" &&
        Date.parse(a.ts) >= started);
    });
    event("real_slo_alert_observed", { burnRate: safeMetric(alert.burnRate), errors: safeMetric(alert.errors) });
    const incident = await waitFor("incident_not_resolved", deadline, async () => {
      const r = await req("controller", "/incidents");
      return r.status === 200 && findVerifiedReset(r.data.incidents, priorIds, faultStarted, faultDurationMs);
    });
    invariant(safeId(incident.id), "invalid_incident");
    event("controller_incident_resolved", { incidentId: incident.id });
    await waitFor("business_recovery_not_verified", deadline, async () => {
      const payment = await pay();
      const health = await req("payments", "/health");
      return payment.status === 201 && payment.data.status === "charged" &&
        health.status === 200 && health.data.chaos?.active === false;
    }, 1200);
    event("real_business_recovery_verified", { syntheticPaymentStatus: 201 });
    scenario.evidence = {
      incidentId: incident.id, controllerResetBeforeExpiry: true,
      successfulBaseline: successes, failedRequests: errors,
      burnRate: safeMetric(alert.burnRate), recoveryCheck: "synthetic charge 201 + chaos inactive",
      elapsedMs: Date.now() - started,
    };
    scenario.state = "passed";
  } catch (e) {
    // No facade repair is performed: bounded fault expires by itself if
    // automation fails. A failed drill must remain failed.
    scenario.state = "failed";
    event("verification_failed", { reason: /^[a-z_]{1,80}$/.test(e.message || "") ? e.message : "local_request_failed" });
    console.error("Aegis demo scenario failed (see safe timeline)");
  } finally {
    scenario.finishedAt = new Date().toISOString();
    await snapshot();
  }
}
function authorized(req) {
  const header = req.headers.authorization || "";
  if (typeof header !== "string" || !header.startsWith("Bearer ") || header.length > 1024) return false;
  return timingSafeEqual(createHash("sha256").update(header.slice(7)).digest(), tokenDigest);
}
const assets = {
  "/": ["text/html; charset=utf-8", readFileSync(path.join(here, "index.html"))],
  "/app.js": ["text/javascript; charset=utf-8", readFileSync(path.join(here, "app.js"))],
  "/style.css": ["text/css; charset=utf-8", readFileSync(path.join(here, "style.css"))],
};
let budget = 60, lastRefill = Date.now();
function allowed() {
  const now = Date.now();
  budget = Math.min(60, budget + (now-lastRefill) / 1000 * 10);
  lastRefill = now;
  if (budget < 1) return false;
  budget--;
  return true;
}
function response(res, code, body, type = "application/json; charset=utf-8") {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    "content-type": type, "content-length": payload.length, "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "x-frame-options": "DENY", "permissions-policy": "camera=(), microphone=(), geolocation=()",
  });
  res.end(payload);
}
facade = http.createServer((req, res) => {
  const route = req.url || "/";
  if (!allowed()) return response(res, 429, { error: "rate_limited" });
  if (req.method === "GET" && route === "/healthz") {
    return response(res, ready ? 200 : 503, { status: ready ? "ready" : "starting" });
  }
  if (req.method === "GET" && Object.hasOwn(assets, route)) {
    return response(res, 200, assets[route][1], assets[route][0]);
  }
  if (req.method === "GET" && route === "/api/status") {
    return response(res, 200, { ...cached, scenario: { ...scenario }, cooldownMs: cooldownRemaining(), sandbox: "single-instance-ephemeral" });
  }
  if (req.method === "POST" && route === "/api/scenario") {
    // Reject all caller-controlled payloads before starting an action.
    if (!authorized(req)) return response(res, 401, { error: "unauthorized" });
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] || 0) !== 0) {
      req.resume(); return response(res, 400, { error: "body_not_allowed" });
    }
    if (!ready || closing) return response(res, 503, { error: "starting" });
    if (scenario.state === "running") return response(res, 409, { error: "scenario_in_progress" });
    pruneRecent();
    if (cooldownRemaining() || recent.length >= MAX_HOURLY || runs >= MAX_BOOT) {
      return response(res, 429, { error: "scenario_limit", cooldownMs: cooldownRemaining() });
    }
    recent.push(Date.now()); runs++;
    scenario.id = randomBytes(8).toString("hex");
    scenario.startedAt = new Date().toISOString(); scenario.finishedAt = null;
    scenario.events = []; scenario.evidence = null; scenario.state = "running";
    event("scenario_started");
    response(res, 202, { id: scenario.id, state: scenario.state });
    void runScenario();
    return;
  }
  // Explicitly no passthrough to /api/payments, /chaos, /audit, /metrics,
  // /incidents, /dashboard or arbitrary service routes.
  return response(res, 404, { error: "not_found" });
});
facade.headersTimeout = 5000;
facade.requestTimeout = 5000;
facade.keepAliveTimeout = 3000;
facade.maxHeadersCount = 32;
facade.on("error", () => { console.error("Aegis demo facade could not bind"); void stop(1); });
launch();
facade.listen(publicPort, bindHost, () => {
  console.log(`Aegis demo facade listening on port ${publicPort}`);
  void refreshLoop();
});
