"use strict";
/** Redis-backed incident + audit store.
 *
 * Before this, incidents/audit lived in the leader's process
 * memory: a follower serving /incidents showed an EMPTY history,
 * and a leader crash lost the timeline mid-incident. Now every
 * incident snapshot and audit event is written to shared state:
 *
 *   aegis:incident:seq        INCR -> globally unique incident ids
 *   aegis:incident:<id>       JSON snapshot (state, timeline, ...)
 *   aegis:incidents:index     list of ids, oldest -> newest
 *   aegis:audit:stream        list of JSON audit events (capped)
 *
 * Any replica (leader or follower) reads the same records, so
 * follower reads are trustworthy. Without REDIS_URL the adapter
 * degrades to process memory — same code, single-replica only,
 * which leader election already warns about loudly.
 *
 * Writes are queued (persistChain) so timeline appends cannot
 * interleave out of order; flush() lets reads in the writing
 * process wait for its own writes (read-your-writes). Retention
 * is capped (maxIncidents/auditMax) — production would ship the
 * audit stream to append-only object storage, this bounds Redis. */
const { log } = require("./hardening");

class IncidentStore {
  constructor(state, { maxIncidents = 200, auditMax = 1000,
                       prefix = "aegis" } = {}) {
    this.state = state;
    this.maxIncidents = maxIncidents;
    this.auditMax = auditMax;
    this.indexKey = `${prefix}:incidents:index`;
    this.auditKey = `${prefix}:audit:stream`;
    this.seqKey = `${prefix}:incident:seq`;
    this.incidentKey = (id) => `${prefix}:incident:${id}`;
    this.chain = Promise.resolve();
    this.known = new Set(); // ids this process already indexed
  }
  /** Globally unique id across replicas (shared INCR). */
  async nextId() {
    const seq = await this.state.incr(this.seqKey);
    return `inc-${seq}`;
  }
  _enqueue(fn) {
    this.chain = this.chain.then(fn).catch((e) =>
      log("error", "incident-store", "persist failed", { error: String(e.message || e) }));
    return this.chain;
  }
  /** Persist a full incident snapshot. isNew appends to the index
   * (and trims retention); updates just overwrite the snapshot. */
  save(incident, { isNew = false } = {}) {
    const snapshot = JSON.stringify(incident);
    const id = incident.id;
    return this._enqueue(async () => {
      await this.state.set(this.incidentKey(id), snapshot);
      if (isNew && !this.known.has(id)) {
        this.known.add(id);
        await this.state.rpush(this.indexKey, id);
        await this.state.ltrim(this.indexKey, -this.maxIncidents, -1);
      }
    });
  }
  appendAudit(entry) {
    const line = JSON.stringify(entry);
    return this._enqueue(async () => {
      await this.state.rpush(this.auditKey, line);
      await this.state.ltrim(this.auditKey, -this.auditMax, -1);
    });
  }
  /** Wait for this process's queued writes (read-your-writes). */
  flush() { return this.chain; }
  async get(id) {
    const raw = await this.state.get(this.incidentKey(id));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  /** Newest-last incident snapshots, capped at limit. Reads go to
   * shared state every time — a follower sees leader writes. */
  async list(limit = 50) {
    const ids = await this.state.lrange(this.indexKey, -limit, -1);
    const out = [];
    for (const id of ids) {
      const incident = await this.get(id);
      if (incident) out.push(incident); // skip trimmed/expired ids
    }
    return out;
  }
  async auditList(limit = 200) {
    const lines = await this.state.lrange(this.auditKey, -limit, -1);
    const out = [];
    for (const line of lines) {
      try { out.push(JSON.parse(line)); } catch { /* skip corrupt */ }
    }
    return out;
  }
  async counts() {
    const incidents = await this.list(this.maxIncidents);
    return {
      total: incidents.length,
      open: incidents.filter((i) => i.state !== "resolved").length,
      actions: (await this.auditList(this.auditMax))
        .filter((a) => a.type === "action").length,
    };
  }
}
module.exports = { IncidentStore };
