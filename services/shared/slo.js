"use strict";
/**
 * SLO / error-budget engine.
 *
 * Polls each service's real Prometheus /metrics endpoint, keeps counter
 * snapshots over a rolling window, and computes per-service:
 *   availability, error ratio, burn rate vs target, error budget left.
 * Fires an alert (recorded in history, exposed via /alerts) when the
 * error ratio over the window breaches the alert threshold with enough
 * traffic to be meaningful. This is the same math as multi-window
 * burn-rate alerting, scaled to demo-sized windows via env config:
 *   SLO_TARGET       default 0.999  (99.9%)
 *   SLO_WINDOW_MS    default 300000 (5 min rolling window)
 *   SLO_POLL_MS      default 2000
 *   ALERT_ERROR_RATIO default 0.05  (5% errors in window -> firing)
 *   ALERT_MIN_REQUESTS default 10
 */

/** Parse http_requests_total lines into {total, errors} for one service. */
function parseRequestCounters(metricsText) {
  let total = 0, errors = 0, uptimeSeconds = null;
  const up = metricsText.match(/^aegis_uptime_seconds\{[^}]*\}\s+([\d.]+)/m);
  if (up) uptimeSeconds = Number(up[1]);
  for (const line of metricsText.split("\n")) {
    const m = line.match(/^http_requests_total\{[^}]*status="(\d+)"[^}]*\}\s+([\d.]+)/);
    if (!m) continue;
    const status = Number(m[1]), value = Number(m[2]);
    total += value;
    if (status >= 500) errors += value;
  }
  return { total, errors, uptimeSeconds };
}

class SloEngine {
  constructor(services, opts = {}) {
    this.services = services; // {name: baseUrl}
    this.target = opts.target ?? Number(process.env.SLO_TARGET || 0.999);
    this.windowMs = opts.windowMs ?? Number(process.env.SLO_WINDOW_MS || 300000);
    this.pollMs = opts.pollMs ?? Number(process.env.SLO_POLL_MS || 2000);
    this.alertRatio = opts.alertRatio ?? Number(process.env.ALERT_ERROR_RATIO || 0.05);
    this.alertMin = opts.alertMin ?? Number(process.env.ALERT_MIN_REQUESTS || 10);
    this.snapshots = new Map(); // name -> [{ts,total,errors,up}]
    this.alerts = [];           // history: {service,state,ts,errorRatio,burnRate,...}
    this.firing = new Map();    // name -> alert object (active)
    this.timer = null;
    // Snapshot sharing: every gateway replica polls the same service
    // counters, then publishes its computed report to shared state;
    // readers serve the freshest published snapshot so ALL replicas
    // answer /slo and /alerts identically (no split-brain burn rate
    // depending on which pod the LB picked). Last-writer-wins with
    // a timestamp freshness check on read.
    this.state = opts.state || null;
    this.instanceId = opts.instanceId ||
      `${require("node:os").hostname()}-${process.pid}`;
    this.snapshotKey = opts.snapshotKey || "aegis:slo:snapshot";
    this.snapshotMaxAgeMs = opts.snapshotMaxAgeMs ??
      Math.max(15000, this.pollMs * 5);
    for (const name of Object.keys(services)) this.snapshots.set(name, []);
  }

  async pollOnce() {
    for (const [name, base] of Object.entries(this.services)) {
      let snap = { ts: Date.now(), total: null, errors: null, up: false };
      try {
        const res = await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const { total, errors, uptimeSeconds } = parseRequestCounters(await res.text());
          snap = { ts: Date.now(), total, errors, up: true, uptimeSeconds };
        }
      } catch { /* service down: snapshot stays up:false */ }
      const arr = this.snapshots.get(name);
      arr.push(snap);
      const cutoff = Date.now() - this.windowMs;
      while (arr.length > 2 && arr[0].ts < cutoff) arr.shift();
      this.evaluate(name);
    }
    await this.publishSnapshot();
  }

  async publishSnapshot() {
    if (!this.state) return false;
    const payload = JSON.stringify({
      ts: Date.now(), instanceId: this.instanceId,
      report: this.report(), alerts: this.alertReport(),
    });
    return this.state.set(this.snapshotKey, payload,
      { ttlMs: this.snapshotMaxAgeMs * 2 });
  }
  async sharedSnapshot() {
    if (!this.state) return null;
    try {
      const raw = await this.state.get(this.snapshotKey);
      if (!raw) return null;
      const snap = JSON.parse(raw);
      if (Date.now() - snap.ts > this.snapshotMaxAgeMs) return null;
      return snap;
    } catch { return null; }
  }
  /** Report every replica agrees on: freshest shared snapshot when
   * available, else this process's own computation. */
  async reportShared() {
    const snap = await this.sharedSnapshot();
    if (snap) return { ...snap.report, source: "shared",
                        instanceId: snap.instanceId, snapshotAgeMs: Date.now() - snap.ts };
    return { ...this.report(), source: "local", instanceId: this.instanceId };
  }
  async alertReportShared() {
    const snap = await this.sharedSnapshot();
    if (snap) return { ...snap.alerts, source: "shared", instanceId: snap.instanceId };
    return { ...this.alertReport(), source: "local", instanceId: this.instanceId };
  }

  /** Windowed stats for one service from counter deltas. */
  stats(name) {
    const arr = this.snapshots.get(name) || [];
    const ups = arr.filter((s) => s.up && s.total !== null);
    const up = arr.length ? arr[arr.length - 1].up : false;
    if (ups.length < 1) {
      return { service: name, up, requests: 0, errors: 0, availability: null,
               errorRatio: null, burnRate: null, budgetRemainingPct: null };
    }
    // Requests and errors belong to the same counter epoch. Independent
    // positive deltas lose requests after a restart and can count more
    // errors than requests. When counters reset (or uptime rolls back),
    // include the new epoch's observed counters together.
    let requests = 0, errors = 0;
    for (let i = 1; i < ups.length; i++) {
      const prev = ups[i - 1], curr = ups[i];
      const dt = curr.total - prev.total;
      const de = curr.errors - prev.errors;
      const uptimeReset = Number.isFinite(prev.uptimeSeconds) &&
        Number.isFinite(curr.uptimeSeconds) && curr.uptimeSeconds < prev.uptimeSeconds;
      // If the aggregate error delta exceeds the request delta, these
      // samples cannot belong to the same monotonic counter epoch.
      if (uptimeReset || dt < 0 || de < 0 || de > dt) {
        requests += curr.total;
        errors += curr.errors;
      } else {
        requests += dt;
        errors += de;
      }
    }
    // Seed: if the earliest snapshot is from a process younger than the
    // window, its counters all fall inside the window, so include them.
    // (Prometheus rate() over recording rules is the production path;
    // this engine is the dependency-free local equivalent.)
    const first = ups[0];
    if (first.uptimeSeconds !== null && first.uptimeSeconds !== undefined &&
        first.uptimeSeconds * 1000 <= this.windowMs) {
      requests += first.total;
      errors += first.errors;
    }
    // No/low traffic: availability is UNKNOWN, not 100%. Reporting
    // 100% on zero requests hides outages and poisons burn-rate
    // alerts (real-world SRE rule: insufficient data != healthy).
    if (requests === 0) {
      return { service: name, up, requests, errors,
        availability: null, errorRatio: null, burnRate: null,
        budgetRemainingPct: null, dataQuality: "no_traffic",
        target: this.target, windowMs: this.windowMs };
    }
    const errorRatio = errors / requests;
    const allowed = 1 - this.target;
    const burnRate = allowed > 0 ? errorRatio / allowed : 0;
    return {
      service: name, up, requests, errors,
      availability: 1 - errorRatio,
      errorRatio, burnRate,
      budgetRemainingPct: Math.max(0, (1 - errorRatio / allowed) * 100),
      dataQuality: requests < this.alertMin ? "low_traffic" : "ok",
      target: this.target, windowMs: this.windowMs,
    };
  }

  evaluate(name) {
    const s = this.stats(name);
    const shouldFire =
      s.requests >= this.alertMin && s.errorRatio !== null && s.errorRatio >= this.alertRatio;
    const active = this.firing.get(name);
    if (shouldFire && !active) {
      const alert = {
        service: name, state: "firing", ts: new Date().toISOString(),
        errorRatio: s.errorRatio, burnRate: s.burnRate,
        requests: s.requests, errors: s.errors,
        message: `SLO burn alert: ${name} error ratio ${(s.errorRatio * 100).toFixed(1)}% ` +
                 `(burn rate ${s.burnRate.toFixed(1)}x vs ${(this.target * 100).toFixed(1)}% target)`,
      };
      this.firing.set(name, alert);
      this.alerts.push(alert);
      console.log(`[slo] ALERT FIRING ${alert.message}`);
    } else if (!shouldFire && active) {
      const resolved = { ...active, state: "resolved", resolvedTs: new Date().toISOString() };
      this.firing.delete(name);
      this.alerts.push(resolved);
      console.log(`[slo] alert resolved for ${name}`);
    }
  }

  report() {
    return {
      target: this.target, windowMs: this.windowMs,
      services: Object.keys(this.services).map((n) => this.stats(n)),
    };
  }

  alertReport() {
    return { active: [...this.firing.values()], history: this.alerts.slice(-50) };
  }

  start() {
    this.pollOnce();
    this.timer = setInterval(() => this.pollOnce(), this.pollMs);
    this.timer.unref?.();
  }
  stop() { if (this.timer) clearInterval(this.timer); }
}

module.exports = { SloEngine, parseRequestCounters };
