"use strict";
/** Controller leader election: Redis lease via SET NX PX + heartbeat
 * renewal with compare-and-set (only the owner can extend/release),
 * monotonic fencing token (INCR) so downstream can reject a stale
 * leader that was partitioned and lost its lease. In-memory fallback
 * (shared MemoryState in tests; process-local without REDIS_URL —
 * that mode assumes a single controller replica and logs loudly).
 *
 * Only the leader runs the remediation loop; followers serve reads.
 * Lease expiry (crash/partition) lets a follower take over within
 * leaseMs. Heartbeat at lease/3 tolerates two missed renewals. */
const crypto = require("node:crypto");
const os = require("node:os");
const { log } = require("./hardening");

class LeaderElector {
  constructor(state, opts = {}) {
    this.state = state;
    this.key = opts.key || "aegis:controller:leader";
    this.fenceKey = opts.fenceKey || "aegis:controller:fence";
    this.leaseMs = opts.leaseMs ?? Number(process.env.LEADER_LEASE_MS || 15000);
    this.heartbeatMs = opts.heartbeatMs ?? Math.max(200, Math.floor(this.leaseMs / 3));
    this.id = opts.id || `${os.hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.onAcquired = opts.onAcquired || (() => {});
    this.onLost = opts.onLost || (() => {});
    this.leader = false;
    this.fencingToken = null;
    this.timer = null;
    this.stopped = true;
  }
  isLeader() { return this.leader; }
  snapshot() {
    return { leader: this.leader, id: this.id,
             fencingToken: this.fencingToken, leaseMs: this.leaseMs,
             backend: this.state.kind };
  }
  async tryAcquire() {
    const won = await this.state.set(this.key, this.id, { nx: true, ttlMs: this.leaseMs });
    if (!won) return false;
    // Fencing token: strictly increases on every takeover, so an
    // action carrying an older token can be rejected downstream.
    this.fencingToken = await this.state.incr(this.fenceKey);
    if (!this.leader) {
      this.leader = true;
      log("info", "leader", "leadership acquired",
        { id: this.id, fencingToken: this.fencingToken, backend: this.state.kind });
      this.onAcquired(this.snapshot());
    }
    return true;
  }
  async renew() {
    if (!this.leader) return this.tryAcquire();
    const ok = await this.state.compareAndSet(this.key, this.id, this.id, this.leaseMs);
    if (!ok) {
      // Lease expired or was taken: step down immediately. Acting
      // on a lost lease is how split-brain double-remediation starts.
      this.leader = false;
      log("error", "leader", "leadership LOST (lease not renewed)", { id: this.id });
      this.onLost(this.snapshot());
      return this.tryAcquire();
    }
    return true;
  }
  async tick() { try { await this.renew(); } catch { /* state layer degrades, never throws */ } }
  async start() {
    this.stopped = false;
    if (this.state.kind !== "redis") {
      log("error", "leader",
        "no REDIS_URL: leader election is PROCESS-LOCAL; run exactly 1 controller replica or set REDIS_URL",
        { id: this.id });
    }
    await this.tick();
    this.timer = setInterval(() => this.tick(), this.heartbeatMs);
    this.timer.unref?.();
    return this.leader;
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.leader) {
      // Release only our own lease so a follower takes over at once
      // instead of waiting out the TTL during rolling deploys.
      await this.state.compareAndDel(this.key, this.id);
      this.leader = false;
      log("info", "leader", "leadership released", { id: this.id });
    }
  }
}
module.exports = { LeaderElector };
