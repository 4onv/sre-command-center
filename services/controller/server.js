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
const startedAt = Date.now();

const incidents = [];
const audit = [];
let incidentSeq = 0;
const state = new Map();

function auditLog(event) {
  const entry = { ts: new Date().toISOString(), ...event };
  audit.push(entry);
  if (audit.length > 500) audit.shift();
  if (AUDIT_LOG) {
    try { fs.appendFileSync(AUDIT_LOG, JSON.stringify(entry) + "\n"); } catch { /* audit file optional */ }
  }
  return entry;
}

function log(incident, msg) {
  incident.timeline.push({ ts: new Date().toISOString(), msg });
  console.log(`[controller] ${incident.service}: ${msg}`);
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
      try { await fetch(`${base}/chaos/reset`, { method: "POST", signal: AbortSignal.timeout(2000) }); } catch {}
    }
  }
  log(incident, "verification timed out after 30s — will keep retrying");
  return false;
}

async function remediate(name, base, incident, health, decision) {
  const st = state.get(name);
  st.remediating = true;
  auditLog({ type: "action", service: name, incident: incident.id,
             action: decision.action, reason: decision.reason });
  try {
    log(incident, `policy decision: ${decision.action} — ${decision.reason}`);
    if (decision.action === "reset_fault" || decision.action === "rollback") {
      try {
        await fetch(`${base}/chaos/reset`, { method: "POST", signal: AbortSignal.timeout(2000) });
        log(incident, "fault reset sent (config rollback)");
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
    }
  } finally { st.remediating = false; }
}

function openIncident(name, reason) {
  const incident = {
    id: `inc-${++incidentSeq}`, service: name, state: "remediating",
    openedTs: new Date().toISOString(), reason, timeline: [],
  };
  incidents.push(incident);
  auditLog({ type: "opened", service: name, incident: incident.id, reason });
  log(incident, `incident opened (${reason})`);
  return incident;
}

async function tick() {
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
        const incident = openIncident(name, "service_down_transient");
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
        st.incident = openIncident(name, health.up ? "harmful_fault" : "service_down");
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
      st.incident = openIncident(name, health.up ? "harmful_fault" : "service_down");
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

const server = http.createServer((req, res) => {
  const p = new URL(req.url, "http://localhost").pathname;
  if (p === "/health") {
    return sendJson(res, 200, {
      status: "ok", service: "controller",
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      watching: Object.keys(SERVICES),
      openIncidents: incidents.filter((i) => i.state !== "resolved").length,
    });
  }
  if (p === "/metrics") {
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
      `aegis_remediation_actions_total ${audit.filter((a) => a.type === "action").length}\n`);
  }
  if (p === "/incidents") return sendJson(res, 200, { incidents: incidents.slice(-50) });
  const pm = p.match(/^\/incidents\/([\w-]+)\/postmortem$/);
  if (pm) {
    const incident = incidents.find((i) => i.id === pm[1]);
    if (!incident) return sendJson(res, 404, { error: "incident_not_found" });
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    return res.end(postmortem(incident));
  }
  if (p === "/audit") return sendJson(res, 200, { audit: audit.slice(-200) });
  if (p === "/status") {
    return sendJson(res, 200, {
      policy: POLICY_CONFIG,
      services: Object.fromEntries([...state.entries()].map(([n, s]) => [n, {
        badSince: s.badSince, remediating: s.remediating,
        incident: s.incident ? s.incident.id : null,
      }])),
    });
  }
  return sendJson(res, 404, { error: "not_found", path: p });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(
    `[controller] listening on :${PORT}, watching ${Object.keys(SERVICES).join(", ")}`));
  setInterval(tick, POLL_MS);
}
module.exports = { server, incidents, audit, tick };
