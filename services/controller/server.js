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
const { DistributedRateLimiter } = require("../shared/ratelimit");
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
const POLL_MS = Number(process.env.POLL_MS || 1000);
const REMEDIATE_DELAY_MS = Number(process.env.REMEDIATE_DELAY_MS || 3000);
const DOCKER_SOCKET = process.env.DOCKER_SOCKET || "";
const AUDIT_LOG = process.env.AUDIT_LOG || "";
const POLICY_CONFIG = {
  maxConcurrent: Number(process.env.MAX_CONCURRENT_REMEDIATIONS || 1),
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
const ACTION_COOLDOWN_MS = Number(process.env.ACTION_COOLDOWN_MS || 30000);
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
let auditHydratedForToken = null;
const state = new Map();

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
async function refreshFromStore() {
  await incidentStore.flush(); // read-your-writes in this process
  const [storedIncidents, storedAudit] = await Promise.all([
    incidentStore.list(50), incidentStore.auditList(500)]);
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

async function verifyRecovery(name, base, incident) {
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const h = await getHealth(base);
    if (h.up && !h.chaos?.active) {
      incident.state = "resolved";
      incident.resolvedTs = new Date().toISOString();
      log(incident, "verification probe passed (health ok, chaos cleared) — incident resolved");
      auditLog({ type: "resolved", service: name, incident: incident.id });
      return true;
    }
    if (h.up && h.chaos?.active) {
      try {
        const r = await fetch(`${base}/chaos/reset`, { method: "POST",
          headers: { ...authHeaders(adminToken), ...fenceHeaders() },
          signal: AbortSignal.timeout(2000) });
        if (r.status === 409) {
          log(incident, "chaos/reset rejected 409 stale fencing token — this replica is no longer leader, standing down");
          return false;
        }
      } catch {}
    }
  }
  log(incident, "verification timed out after 30s — will keep retrying");
  return false;
}

async function remediate(name, base, incident, health, decision) {
  const st = state.get(name);
  // Fencing: re-check leadership at action time, not just tick time.
  if (!elector.isLeader()) {
    slog("error", "controller", "remediation aborted: not leader",
      { service: name, incident: incident.id });
    return;
  }
  const traceCtx = { traceId: require("node:crypto").randomBytes(16).toString("hex"),
    spanId: require("node:crypto").randomBytes(8).toString("hex"),
    parentSpanId: null, sampled: true };
  const span = startSpan("controller", `remediate ${name}`, traceCtx,
    { incident: incident.id, action: decision.action,
      fencingToken: elector.fencingToken });
  // Idempotency: same incident+action executes once, however many
  // ticks/replicas/replays ask. Cooldown persists in shared state
  // so a controller restart cannot immediately re-act (flap guard).
  const idemKey = `aegis:action:${incident.id}:${decision.action}`;
  if (!idempotency.claim(idemKey).fresh) {
    slog("info", "controller", "duplicate action suppressed (idempotency)", { service: name, incident: incident.id });
    return;
  }
  const cooldownKey = `aegis:cooldown:${name}`;
  const last = Number((await stateStore.get(cooldownKey)) || 0);
  if (last && Date.now() - last < ACTION_COOLDOWN_MS && decision.action !== "restart") {
    slog("info", "controller", "action in cooldown, deferring", { service: name, incident: incident.id });
    return;
  }
  await stateStore.set(cooldownKey, Date.now(), { ttlMs: ACTION_COOLDOWN_MS * 4 });
  st.remediating = true;
  auditLog({ type: "action", service: name, incident: incident.id,
             action: decision.action, reason: decision.reason });
  try {
    log(incident, `policy decision: ${decision.action} — ${decision.reason}`);
    if (decision.action === "reset_fault" || decision.action === "rollback") {
      try {
        const r = await fetch(`${base}/chaos/reset`, { method: "POST",
          headers: { ...authHeaders(adminToken), ...fenceHeaders(),
                     ...traceHeaders(childContext(traceCtx)) },
          signal: AbortSignal.timeout(2000) });
        log(incident, r.status === 409
          ? "fault reset REJECTED 409 stale fencing token — ex-leader, action not executed downstream"
          : "fault reset sent (config rollback)");
      } catch { log(incident, "fault reset failed; verification will retry"); }
    }
    if (decision.action === "restart" || decision.action === "rollback") {
      const container = process.env[`CONTAINER_${name.toUpperCase()}`] || `aegisops-${name}`;
      const restarted = await dockerRestart(container);
      log(incident, restarted
        ? `docker restart issued for container ${container}`
        : "no docker socket; relying on compose restart policy / k8s liveness probe");
    }
    if (await verifyRecovery(name, base, incident)) {
      st.badSince = null; st.incident = null;
      idempotency.complete(idemKey, "resolved");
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

async function tick() {
  if (!elector.isLeader()) return; // follower: reads only, no actions
  if (auditHydratedForToken !== elector.fencingToken) {
    // New leader: inherit prior leader's audit/incidents before
    // acting, so flap damping counts actions we did not take.
    auditHydratedForToken = elector.fencingToken;
    await refreshFromStore().catch(() => {});
  }
  for (const [name, base] of Object.entries(SERVICES)) {
    if (!state.has(name)) state.set(name, { badSince: null, incident: null, remediating: false, wasBad: false });
    const st = state.get(name);
    const health = await getHealth(base);
    const harmful = health.up && health.chaos &&
      (health.chaos.errorRate >= 0.2 || health.chaos.latencyMs >= 1000);
    const bad = !health.up || harmful;

    if (!bad) {
      // Transient outage that self-recovered: still audit it.
      if (st.wasBad && !st.incident) {
        const incident = await openIncident(name, "service_down_transient");
        incident.state = "resolved";
        incident.resolvedTs = new Date().toISOString();
        log(incident, "recovered before remediation delay (restart policy / liveness) — verified healthy, no action needed");
        auditLog({ type: "resolved", service: name, incident: incident.id, transient: true });
      }
      st.badSince = null; st.wasBad = false;
      continue;
    }
    st.wasBad = true;
    if (!st.badSince) st.badSince = Date.now();
    if (st.remediating) continue;
    if (Date.now() - st.badSince < REMEDIATE_DELAY_MS) continue;

    const decision = evaluatePolicy({
      up: health.up, chaos: health.chaos,
      budgetRemainingPct: await budgetFor(name),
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
      if (!st.incident.policyNoted) {
        st.incident.policyNoted = true;
        st.incident.state = decision.action === "page_human" ? "paged_human" : "deferred_freeze";
        log(st.incident, `policy decision: ${decision.action} — ${decision.reason}`);
        auditLog({ type: "policy", service: name, incident: st.incident.id,
                   action: decision.action, reason: decision.reason });
      }
      continue;
    }

    if (!st.incident || st.incident.state === "resolved") {
      st.incident = await openIncident(name, health.up ? "harmful_fault" : "service_down");
    }
    st.incident.state = "remediating";
    remediate(name, base, st.incident, health, decision);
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
    `error budget, flap damping); recovery verified by health probe.`,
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
  const rl = await limiter.allow(req.socket.remoteAddress || "unknown");
  if (!rl.ok) { res.setHeader("retry-after", String(rl.retryAfterSec));
    return sendJson(res, 429, { error: "rate_limited", requestId: rid }); }
  if (p === "/live") return sendJson(res, 200, { status: "ok", service: "controller", requestId: rid });
  if (p === "/ready") return sendJson(res, draining ? 503 : 200,
    { status: draining ? "draining" : "ok", service: "controller",
      stateBackend: stateStore.kind, requestId: rid });
  if (p === "/health") {
    return sendJson(res, 200, {
      status: "ok", service: "controller",
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      watching: Object.keys(SERVICES), leader: elector.snapshot(),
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
  setInterval(tick, POLL_MS);
}
module.exports = { server, incidents, audit, tick, stateStore, elector,
  incidentStore, refreshFromStore, shutdown: drain.shutdown };
