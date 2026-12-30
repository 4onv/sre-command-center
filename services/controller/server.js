"use strict";
/**
 * Aegis remediation controller (port 8084).
 *
 * Core loop: RED metrics -> SLO burn alert -> POLICY evaluation
 * (blast radius, freeze windows, error budget, flap damping) ->
 * automated action (reset fault / restart / rollback) ->
 * verification probe -> audit log + postmortem timeline.
 *
 * Actions are real in every environment:
 *  - reset_fault: POST /chaos/reset on the service (config rollback)
 *  - restart: Docker API restart when a socket is mounted (Compose);
 *    otherwise Compose restart policy / k8s liveness probe revives
 *    the process and the controller verifies.
 *  - rollback: reset + restart; in Kubernetes with Argo Rollouts the
 *    AnalysisTemplate aborts the canary automatically on burn-rate
 *    breach (deploy/rollouts/), controller records + verifies.
 * Transient outages that recover before the remediation delay are
 * still recorded as resolved incidents (audit completeness).
 *
 * Endpoints: /health /metrics /incidents /incidents/:id/postmortem
 *            /audit /status
 * Env: *_URL per service, GATEWAY_URL (SLO budget source),
 * POLL_MS, REMEDIATE_DELAY_MS, FREEZE_WINDOWS="22:00-06:00",
 * MAX_CONCURRENT_REMEDIATIONS, DOCKER_SOCKET, AUDIT_LOG (JSONL path).
 */
const http = require("node:http");
const fs = require("node:fs");
const { sendJson } = require("../shared/service");
const { evaluatePolicy, parseFreezeWindows } = require("./policy");
const { log: slog, requestId, authHeaders, IdempotencyStore,
        validateConfig, rules, AuditWriter,
        gracefulShutdown } = require("../shared/hardening");
const { createState } = require("../shared/state");
const { DistributedRateLimiter, isLocalProbe } = require("../shared/ratelimit");
const { Authenticator } = require("../shared/auth");
const { LeaderElector } = require("../shared/leader");
const { IncidentStore } = require("../shared/incident-store");
const { contextFromRequest, childContext, traceHeaders, startSpan } = require("../shared/tracing");

const SERVICES = {
  orders: process.env.ORDERS_URL || "http://localhost:8081",
  payments: process.env.PAYMENTS_URL || "http://localhost:8082",
  inventory: process.env.INVENTORY_URL || "http://localhost:8083",
};
const GATEWAY_URL = process.env.GATEWAY_URL || "http://localhost:8080";
const PORT = Number(process.env.PORT) || 8084;
function boundedInt(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}
const POLL_MS = boundedInt("POLL_MS", 1000, 10, 60000);
const REMEDIATE_DELAY_MS = boundedInt("REMEDIATE_DELAY_MS", 3000, 1, 3600000);
const VERIFY_INTERVAL_MS = boundedInt("VERIFY_INTERVAL_MS", 1000, 10, 60000);
const VERIFY_TIMEOUT_MS = boundedInt("VERIFY_TIMEOUT_MS", 30000, VERIFY_INTERVAL_MS, 300000);
const ACTION_COOLDOWN_MS = boundedInt("ACTION_COOLDOWN_MS", 30000, 0, 3600000);
const VERIFY_SUCCESS_SAMPLES = 2;
const DOCKER_SOCKET = process.env.DOCKER_SOCKET || "";
const AUDIT_LOG = process.env.AUDIT_LOG || "";
const POLICY_CONFIG = {
  maxConcurrent: boundedInt("MAX_CONCURRENT_REMEDIATIONS", 1, 1, 100),
  maxActionsPerHour: boundedInt("MAX_ACTIONS_PER_HOUR", 5, 1, 100),
  freezeWindows: parseFreezeWindows(process.env.FREEZE_WINDOWS || ""),
};
validateConfig("controller", [["PORT", PORT, rules.port],
  ["POLL_MS", POLL_MS, rules.positive],
  ["REMEDIATE_DELAY_MS", REMEDIATE_DELAY_MS, rules.positive],
  ["GATEWAY_URL", GATEWAY_URL, rules.url],
  ["AEGIS_ADMIN_TOKEN", process.env.AEGIS_ADMIN_TOKEN || "", rules.token]]);
const adminToken = process.env.AEGIS_ADMIN_TOKEN || "";
if (!adminToken) slog("error", "controller", "AEGIS_ADMIN_TOKEN unset: admin endpoints UNAUTHENTICATED (local dev only)");
const stateStore = createState();
const authenticator = new Authenticator({ adminToken });
const limiter = new DistributedRateLimiter(stateStore,
  { scope: "controller", limit: 600, windowMs: 6000 });
// Leader election: only the lease holder remediates. Followers
// serve reads and take over within LEADER_LEASE_MS of a crash.
const elector = new LeaderElector(stateStore, {
  leaseMs: Number(process.env.LEADER_LEASE_MS || 15000) });
const idempotency = new IdempotencyStore();
const auditWriter = new AuditWriter(AUDIT_LOG,
  { maxBytes: Number(process.env.AUDIT_MAX_BYTES || 5 * 1024 * 1024) });
let draining = false;
const startedAt = Date.now();

// Local caches for sync paths (metrics, flap damping). Source of
// truth is the shared IncidentStore: followers read leader writes
// from Redis, and history survives leader crash/takeover.
const incidents = [];
const audit = [];
const incidentStore = new IncidentStore(stateStore, {
  maxIncidents: Number(process.env.INCIDENT_RETENTION || 200),
  auditMax: Number(process.env.AUDIT_RETENTION || 1000),
});
let hydratedForToken = null;
const state = new Map();
let tickRunning = false;
let skippedTicks = 0;
let verificationFailures = 0;

function auditLog(event) {
  const entry = { ts: new Date().toISOString(), ...event,
                  leaderId: elector.id, fencingToken: elector.fencingToken };
  audit.push(entry);
  if (audit.length > 500) audit.shift();
  auditWriter.write(entry); // JSONL + size rotation, mode 0600
  incidentStore.appendAudit(entry); // shared stream: follower-visible
  return entry;
}
function fenceHeaders() {
  return elector.fencingToken === null ? {}
    : { "x-aegis-fencing-token": String(elector.fencingToken) };
}
/** Refresh local caches from shared store (follower reads and
 * post-takeover flap damping see the previous leader's history). */
async function refreshFromStore(limit = 50) {
  await incidentStore.flush(); // read-your-writes in this process
  const [storedIncidents, storedAudit] = await Promise.all([
    incidentStore.list(limit), incidentStore.auditList(500)]);
  if (storedIncidents.length) {
    incidents.length = 0; incidents.push(...storedIncidents);
  }
  if (storedAudit.length) {
    audit.length = 0; audit.push(...storedAudit);
  }
  return { incidents: storedIncidents, audit: storedAudit };
}

function log(incident, msg) {
  incident.timeline.push({ ts: new Date().toISOString(), msg });
  slog("info", "controller", msg, { service: incident.service, incident: incident.id });
  incidentStore.save(incident); // snapshot: followers see timeline live
}

async function getHealth(base) {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { up: false };
    return { up: true, ...(await res.json()) };
  } catch { return { up: false }; }
}

async function budgetFor(name) {
  try {
    const res = await fetch(`${GATEWAY_URL}/slo`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const report = await res.json();
    const svc = report.services.find((s) => s.service === name);
    return svc ? svc.budgetRemainingPct : null;
  } catch { return null; }
}

function dockerRestart(container) {
  return new Promise((resolve) => {
    if (!DOCKER_SOCKET || !fs.existsSync(DOCKER_SOCKET)) return resolve(false);
    const req = http.request(
      { socketPath: DOCKER_SOCKET, path: `/containers/${container}/restart?t=2`, method: "POST" },
      (res) => { res.resume(); res.on("end", () => resolve(res.statusCode < 300)); },
    );
    req.on("error", () => resolve(false));
    req.setTimeout(5000, () => req.destroy());
    req.end();
  });
}

function actionsLastHour(name) {
  const cutoff = Date.now() - 3600_000;
  return audit.filter((a) => a.service === name && a.type === "action" &&
    new Date(a.ts).getTime() > cutoff).length;
}
function activeRemediations() {
  return [...state.values()].filter((s) => s.remediating).length;
}

function harmfulHealth(health) {
  return !health.up || !!(health.chaos &&
    (health.chaos.errorRate >= 0.2 || health.chaos.latencyMs >= 1000));
}
function recoveredHealth(health) {
  return health.up && !health.chaos?.active;
}
function resolveIncident(name, incident, explanation, extra = {}) {
  if (incident.state === "resolved") return;
  incident.state = "resolved";
  incident.resolvedTs = new Date().toISOString();
  log(incident, explanation);
  auditLog({ type: "resolved", service: name, incident: incident.id, ...extra });
}
function clearState(st) {
  st.badSince = null;
  st.incident = null;
  st.wasBad = false;
  st.badReason = null;
  st.healthySamples = 0;
  st.retryAfter = 0;
}

async function verifyRecovery(name, base, incident, stillLeader) {
  // Verification is observation-only. Any new mutation is a new action
  // and must return to the policy gate (including flap and freeze checks).
  const deadline = performance.now() + VERIFY_TIMEOUT_MS;
  let consecutive = 0;
  while (performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(VERIFY_INTERVAL_MS, deadline - performance.now())));
    const h = await getHealth(base);
    if (!stillLeader()) return false;
    consecutive = recoveredHealth(h) ? consecutive + 1 : 0;
    if (consecutive >= VERIFY_SUCCESS_SAMPLES) {
      resolveIncident(name, incident, "verification passed (two consecutive healthy probes, chaos cleared) — incident resolved");
      return true;
    }
  }
  return false;
}

function deferAttempt(st, incident, stateName, reason) {
  incident.state = stateName;
  st.retryAfter = Date.now() + Math.max(100, Math.min(ACTION_COOLDOWN_MS, 1000));
  if (incident.lastPolicyDecision !== stateName) {
    incident.lastPolicyDecision = stateName;
    log(incident, reason);
    auditLog({ type: "policy", service: incident.service, incident: incident.id,
               action: stateName, reason });
  }
}

async function remediate(name, base, incident, decision) {
  const st = state.get(name);
  st.remediating = true; // reserve slot BEFORE shared-state or network awaits
  st.healthySamples = 0;
  const fence = elector.fencingToken;
  const stillLeader = () => !draining && elector.isLeader() && elector.fencingToken === fence;
  const traceCtx = { traceId: require("node:crypto").randomBytes(16).toString("hex"),
    spanId: require("node:crypto").randomBytes(8).toString("hex"),
    parentSpanId: null, sampled: true };
  const span = startSpan("controller", `remediate ${name}`, traceCtx,
    { incident: incident.id, action: decision.action, fencingToken: fence });
  let idemKey = null;
  let actionStarted = false;
  try {
    if (!stillLeader()) {
      return;
    }
    // Shared-state adapter normally falls back to memory on Redis errors.
    // Fail closed for mutation coordination instead of double-dispatching
    // from isolated fallback maps. The normal local lab uses MemoryState.
    if (stateStore.kind === "redis" && !(await stateStore.healthy())) {
      deferAttempt(st, incident, "deferred_state", "shared cooldown state unavailable; no automated mutation");
      return;
    }
    if (ACTION_COOLDOWN_MS > 0) {
      // Atomic per-service cooldown reservation; includes restart actions.
      // A denied cooldown does not consume the idempotency key/action budget.
      const admitted = await stateStore.set(`aegis:cooldown:${name}`, Date.now(),
        { ttlMs: ACTION_COOLDOWN_MS, nx: true });
      if (stateStore.kind === "redis" && stateStore.degraded) {
        deferAttempt(st, incident, "deferred_state", "shared cooldown state degraded; no automated mutation");
        return;
      }
      if (!admitted) {
        deferAttempt(st, incident, "deferred_cooldown", "shared action cooldown active; deferring without mutation");
        return;
      }
    }
    // Health can change while acquiring the cooldown. Re-check before I/O;
    // if the fault changed category, return to policy instead of using a stale action.
    const health = await getHealth(base);
    if (!stillLeader()) return;
    if (!harmfulHealth(health) || (decision.action === "restart") !== !health.up) {
      deferAttempt(st, incident, "deferred_recheck", "health or shutdown state changed; re-evaluate before mutation");
      return;
    }
    const attempt = (incident.attempts || 0) + 1;
    idemKey = `aegis:action:${incident.id}:${attempt}:${decision.action}`;
    if (!idempotency.claim(idemKey).fresh) {
      deferAttempt(st, incident, "deferred_duplicate", "duplicate attempt suppressed");
      return;
    }
    incident.attempts = attempt;
    incident.lastPolicyDecision = null;
    incident.state = "remediating";
    auditLog({ type: "action", service: name, incident: incident.id, action: decision.action, reason: decision.reason });
    await incidentStore.flush();
    if (!stillLeader()) return;
    actionStarted = true;
    log(incident, `policy decision: ${decision.action} — ${decision.reason}`);
    if (decision.action === "reset_fault" || decision.action === "rollback") {
      try {
        const response = await fetch(`${base}/chaos/reset`, { method: "POST", headers: { ...authHeaders(adminToken), ...fenceHeaders(), ...traceHeaders(childContext(traceCtx)) }, signal: AbortSignal.timeout(2000) });
        if (!stillLeader() || response.status === 409) return;
        log(incident, response.ok ? "fault reset sent (config rollback)" : `fault reset rejected (HTTP ${response.status})`);
      } catch { log(incident, "fault reset failed; verification is read-only"); }
    }
    if ((decision.action === "restart" || decision.action === "rollback") && stillLeader()) {
      const container = process.env[`CONTAINER_${name.toUpperCase()}`] || `aegisops-${name}`;
      const restarted = await dockerRestart(container);
      log(incident, restarted
        ? `docker restart issued for container ${container}`
        : "no docker socket; relying on compose restart policy / k8s liveness probe");
    } else if (decision.action === "restart" || decision.action === "rollback") {
      log(incident, "leadership changed after admission; skipped restart");
    }
    const verified = await verifyRecovery(name, base, incident, stillLeader);
    if (!stillLeader()) return;
    if (verified) {
      idempotency.complete(idemKey, "resolved");
      clearState(st);
    } else {
      incident.state = "verification_failed";
      verificationFailures++;
      st.retryAfter = Date.now() + ACTION_COOLDOWN_MS;
      idempotency.complete(idemKey, "verification_failed");
      log(incident, "verification timed out; no extra mutation, any retry requires a new policy decision");
      auditLog({ type: "verification_failed", service: name, incident: incident.id });
    }
  } catch {
    if (!stillLeader()) return;
    if (!actionStarted) {
      deferAttempt(st, incident, "deferred_state", "coordination failed; no automated mutation");
    } else {
      incident.state = "verification_failed";
      verificationFailures++;
      st.retryAfter = Date.now() + ACTION_COOLDOWN_MS;
      if (idemKey) idempotency.complete(idemKey, "verification_failed");
      log(incident, "remediation failed; retry requires a new policy decision");
      auditLog({ type: "verification_failed", service: name, incident: incident.id });
    }
  } finally { st.remediating = false; span.end(incident.state === "resolved" ? "ok" : "error"); }
}

async function openIncident(name, reason) {
  const incident = {
    id: await incidentStore.nextId(), service: name, state: "remediating",
    openedTs: new Date().toISOString(), reason, timeline: [],
  };
  incidents.push(incident);
  await incidentStore.save(incident, { isNew: true });
  auditLog({ type: "opened", service: name, incident: incident.id, reason });
  log(incident, `incident opened (${reason})`);
  return incident;
}

async function observeHealthy(name, st, health) {
  if (st.remediating) return; // verification owns the active incident
  if (!st.wasBad && !st.incident) return;
  if (!recoveredHealth(health)) {
    st.healthySamples = 0;
    return;
  }
  st.healthySamples++;
  if (st.healthySamples < VERIFY_SUCCESS_SAMPLES) return;
  if (!st.incident && st.wasBad) {
    st.incident = await openIncident(name, `${st.badReason || "service_down"}_transient`);
  }
  if (st.incident && st.incident.state !== "resolved") {
    resolveIncident(name, st.incident, "recovered without another automated action (two healthy probes)",
                    { selfRecovered: true });
  }
  clearState(st);
}

function newServiceState() {
  return { badSince: null, incident: null, remediating: false, wasBad: false,
    healthySamples: 0, retryAfter: 0, badReason: null };
}

async function runTick() {
  const token = elector.fencingToken;
  const stillLeader = () => !draining && elector.isLeader() && elector.fencingToken === token;
  if (hydratedForToken !== token) {
    // A hot follower must resume the existing incident, not just its audit
    // history. In particular, a leader can crash after a reset succeeded but
    // before verification; otherwise a healthy service leaves an orphaned
    // incident forever. Read the retained snapshots, not the API's last 50.
    const fallbackCount = stateStore.fallbackCount;
    if (stateStore.kind === "redis" && !(await stateStore.healthy())) return;
    const stored = await refreshFromStore(incidentStore.maxIncidents);
    if (!stillLeader() || (stateStore.kind === "redis" &&
        (stateStore.degraded || stateStore.fallbackCount !== fallbackCount))) return;
    // Reset only the process-local per-service state. No remediation slot
    // or prior health sample belongs to the new leadership term.
    state.clear();
    const latest = new Map(stored.incidents.map(i => [i.service, i]));
    for (const name of Object.keys(SERVICES)) {
      const incident = latest.get(name);
      if (!incident || incident.state === "resolved") continue;
      // The previous leader may have persisted action admission before
      // its next incident snapshot. Preserve the attempt sequence.
      const admitted = stored.audit.filter(a => a.type === "action" && a.incident === incident.id).length;
      incident.attempts = Math.max(incident.attempts || 0, admitted);
      state.set(name, { ...newServiceState(), incident, wasBad: true,
        badReason: incident.reason });
    }
    hydratedForToken = token;
  }
  for (const [name, base] of Object.entries(SERVICES)) {
    if (!stillLeader()) return;
    if (!state.has(name)) state.set(name, newServiceState());
    const st = state.get(name);
    // Do not compete with an ongoing action or close its incident from a poll.
    if (st.remediating) continue;
    let health = await getHealth(base);
    if (!stillLeader()) return;
    if (!harmfulHealth(health)) {
      await observeHealthy(name, st, health);
      continue;
    }
    st.healthySamples = 0;
    if (!st.wasBad) st.badReason = health.up ? "harmful_fault" : "service_down";
    st.wasBad = true;
    if (!st.badSince) st.badSince = Date.now();
    if (Date.now() - st.badSince < REMEDIATE_DELAY_MS || Date.now() < st.retryAfter) continue;
    const budget = await budgetFor(name);
    // Budget lookup can be slow; never act on a stale health sample.
    health = await getHealth(base);
    if (!stillLeader()) return;
    if (!harmfulHealth(health)) {
      await observeHealthy(name, st, health);
      continue;
    }
    const decision = evaluatePolicy({
      up: health.up, chaos: health.chaos,
      budgetRemainingPct: budget,
      activeRemediations: activeRemediations(),
      fleetSize: Object.keys(SERVICES).length,
      actionsLastHour: actionsLastHour(name),
      now: new Date(), config: POLICY_CONFIG,
    });

    if (decision.action === "none") continue;
    if (decision.action === "defer_freeze" || decision.action === "page_human") {
      if (!st.incident || st.incident.state === "resolved") {
        st.incident = await openIncident(name, health.up ? "harmful_fault" : "service_down");
      }
      const policyKey = `${decision.action}:${decision.reason}`;
      st.incident.state = decision.action === "page_human" ? "paged_human" : "deferred_freeze";
      if (st.incident.lastPolicyDecision !== policyKey) {
        st.incident.lastPolicyDecision = policyKey;
        log(st.incident, `policy decision: ${decision.action} — ${decision.reason}`);
        auditLog({ type: "policy", service: name, incident: st.incident.id,
                   action: decision.action, reason: decision.reason });
      }
      continue;
    }

    if (!st.incident || st.incident.state === "resolved") {
      st.incident = await openIncident(name, health.up ? "harmful_fault" : "service_down");
    }
    // Slot is reserved synchronously by remediate before it awaits I/O.
    if (!stillLeader()) return;
    void remediate(name, base, st.incident, decision);
  }
}

async function tick() {
  if (draining || !elector.isLeader()) return false;
  if (tickRunning) { skippedTicks++; return false; }
  tickRunning = true;
  try {
    await runTick();
    return true;
  } catch {
    if (elector.isLeader()) auditLog({ type: "controller_error", reason: "poll failed; next tick will retry" });
    return false;
  } finally {
    tickRunning = false;
  }
}

function postmortem(incident) {
  const lines = [
    `# Postmortem ${incident.id} — ${incident.service}`,
    ``,
    `- Reason: ${incident.reason}`,
    `- Opened: ${incident.openedTs}`,
    `- Resolved: ${incident.resolvedTs || "open"}`,
    `- State: ${incident.state}`,
    ``, `## Timeline`,
    ...incident.timeline.map((t) => `- ${t.ts} — ${t.msg}`),
    ``, `## Detection / remediation`,
    `Detected by controller health + chaos polling and SLO burn-rate`,
    `alerting; remediated under policy (blast radius, freeze windows,`,
    `error budget, flap damping); recovery verified by consecutive healthy probes; verification is read-only.`,
    ``, `## Follow-ups`,
    `- [ ] Confirm root cause (chaos drill vs real fault)`,
    `- [ ] Check error budget impact for ${incident.service}`,
    `- [ ] Tune alert thresholds if detection was slow/noisy`,
  ];
  return lines.join("\n") + "\n";
}

const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, "http://localhost").pathname;
  const rid = requestId(req);
  const traceCtx = contextFromRequest(req);
  res.setHeader("x-request-id", rid);
  for (const [k, v] of Object.entries(traceHeaders(traceCtx))) res.setHeader(k, v);
  if (!isLocalProbe(req.method, p)) {
    const rl = await limiter.allow(req.socket.remoteAddress || "unknown");
    if (!rl.ok) { res.setHeader("retry-after", String(rl.retryAfterSec));
      return sendJson(res, 429, { error: "rate_limited", requestId: rid }); }
  }
  if (p === "/live") return sendJson(res, 200, { status: "ok", service: "controller", requestId: rid });
  if (p === "/ready") return sendJson(res, draining ? 503 : 200,
    { status: draining ? "draining" : "ok", service: "controller",
      stateBackend: stateStore.kind, requestId: rid });
  if (p === "/health") {
    return sendJson(res, 200, {
      status: "ok", service: "controller",
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      watching: Object.keys(SERVICES), leader: elector.snapshot(),
      incidentStateReady: elector.isLeader() && hydratedForToken === elector.fencingToken,
      openIncidents: (await refreshFromStore()).incidents
        .filter((i) => i.state !== "resolved").length,
    });
  }
  if (p === "/metrics") {
    await refreshFromStore();
    const open = incidents.filter((i) => i.state !== "resolved").length;
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
    return res.end(
      `aegis_up{service="controller"} 1\n` +
      `# HELP aegis_open_incidents Currently open remediation incidents.\n` +
      `# TYPE aegis_open_incidents gauge\naegis_open_incidents ${open}\n` +
      `# HELP aegis_incidents_total Total incidents handled.\n` +
      `# TYPE aegis_incidents_total counter\naegis_incidents_total ${incidents.length}\n` +
      `# HELP aegis_remediation_actions_total Automated actions taken.\n` +
      `# TYPE aegis_remediation_actions_total counter\n` +
      `aegis_remediation_actions_total ${audit.filter((a) => a.type === "action").length}\n` +
      `# HELP aegis_controller_skipped_ticks_total counter\n` +
      `# TYPE aegis_controller_skipped_ticks_total counter\naegis_controller_skipped_ticks_total ${skippedTicks}\n` +
      `# HELP aegis_verification_failures_total counter\n` +
      `# TYPE aegis_verification_failures_total counter\naegis_verification_failures_total ${verificationFailures}\n` +
      `# HELP aegis_active_remediations gauge\n` +
      `# TYPE aegis_active_remediations gauge\naegis_active_remediations ${activeRemediations()}\n` +
      `# HELP aegis_leader 1 when this replica holds the remediation lease.\n` +
      `# TYPE aegis_leader gauge\naegis_leader ${elector.isLeader() ? 1 : 0}\n`);
  }
  if (p === "/incidents") {
    if (!(await authenticator.verify(req)).ok) return sendJson(res, 401, { error: "unauthorized", requestId: rid });
    // Follower-trustworthy: always read shared store, not local cache.
    const { incidents: stored } = await refreshFromStore();
    return sendJson(res, 200, { incidents: stored.length ? stored : incidents.slice(-50),
                                leader: elector.snapshot(), source: stateStore.kind });
  }
  const pm = p.match(/^\/incidents\/([\w-]+)\/postmortem$/);
  if (pm) {
    await incidentStore.flush();
    const incident = (await incidentStore.get(pm[1])) ||
      incidents.find((i) => i.id === pm[1]);
    if (!incident) return sendJson(res, 404, { error: "incident_not_found" });
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    return res.end(postmortem(incident));
  }
  if (p === "/audit") {
    if (!(await authenticator.verify(req)).ok) return sendJson(res, 401, { error: "unauthorized", requestId: rid });
    const { audit: stored } = await refreshFromStore();
    return sendJson(res, 200, { audit: (stored.length ? stored : audit).slice(-200),
                                source: stateStore.kind });
  }
  if (p === "/status") {
    if (!(await authenticator.verify(req)).ok) return sendJson(res, 401, { error: "unauthorized", requestId: rid });
    return sendJson(res, 200, {
      policy: POLICY_CONFIG, leader: elector.snapshot(),
      incidentStateReady: elector.isLeader() && hydratedForToken === elector.fencingToken,
      services: Object.fromEntries([...state.entries()].map(([n, s]) => [n, {
        badSince: s.badSince, remediating: s.remediating,
        incident: s.incident ? s.incident.id : null,
      }])),
    });
  }
  return sendJson(res, 404, { error: "not_found", path: p });
});

const drain = gracefulShutdown(server, { service: "controller",
  onShutdown: async () => { draining = true; await incidentStore.flush(); await elector.stop(); } });
if (require.main === module) {
  server.listen(PORT, ...(process.env.AEGIS_BIND_HOST ? [process.env.AEGIS_BIND_HOST] : []), () => slog("info", "controller", "listening",
    { port: PORT, watching: Object.keys(SERVICES), auth: Boolean(adminToken),
      stateBackend: stateStore.kind }));
  elector.start().then(() => slog("info", "controller", "leader election started",
    elector.snapshot()));
  setInterval(() => { void tick(); }, POLL_MS);
}
module.exports = { server, incidents, audit, tick, stateStore, elector,
  incidentStore, refreshFromStore, shutdown: drain.shutdown };
