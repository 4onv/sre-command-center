"use strict";
/** Controller leader election. Acquisition atomically allocates a lease and
 * monotonically increasing fencing term. Configured Redis is authoritative:
 * an outage never elects a process-local leader. MemoryState is only for the
 * explicit single-replica local lab. */
const crypto = require("node:crypto");
const os = require("node:os");
const { performance } = require("node:perf_hooks");
const { log } = require("./hardening");

class LeaderElector {
  constructor(state, opts = {}) {
    this.state = state;
    this.key = opts.key || "aegis:controller:leader";
    this.fenceKey = opts.fenceKey || "aegis:controller:fence";
    this.leaseMs = opts.leaseMs ?? Number(process.env.LEADER_LEASE_MS || 15000);
    this.heartbeatMs = opts.heartbeatMs ?? Math.max(200, Math.floor(this.leaseMs / 3));
    if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs <= 0 ||
        !Number.isSafeInteger(this.heartbeatMs) || this.heartbeatMs <= 0) {
      throw new Error("leader lease and heartbeat must be positive integers");
    }
    this.id = opts.id || `${os.hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.onAcquired = opts.onAcquired || (() => {});
    this.onLost = opts.onLost || (() => {});
    this.leader = false;
    this.fencingToken = null;
    this.deadline = 0;
    this.timer = null;
    this.inFlight = null;
    this.stopped = false;
  }
  _lose(reason) {
    if (!this.leader) return;
    this.leader = false;
    this.deadline = 0;
    log("error", "leader", "leadership LOST", { id: this.id, reason });
    this.onLost(this.snapshot());
  }
  isLeader() {
    // A suspended/stalled process must not act after its last acknowledged
    // lease expires just because its heartbeat callback has not run yet.
    if (this.leader && (this.stopped || performance.now() >= this.deadline)) {
      this._lose("local lease deadline expired or stopped");
    }
    return this.leader;
  }
  snapshot() {
    return { leader: this.isLeader(), id: this.id,
             fencingToken: this.fencingToken, leaseMs: this.leaseMs,
             backend: this.state.kind };
  }
  async _release() {
    try { await this.state.releaseLease(this.key, this.id); }
    catch { /* unknown outcome: wait for authoritative lease expiry */ }
  }
  _serialize(fn) {
    if (this.stopped) return Promise.resolve(false);
    if (this.inFlight) return this.inFlight;
    const pending = Promise.resolve().then(fn).catch(error => {
      this._lose("lease operation failed");
      log("error", "leader", "authoritative lease unavailable", { id: this.id, error: String(error.message || error) });
      return false;
    }).finally(() => { this.inFlight = null; });
    this.inFlight = pending;
    return pending;
  }
  async _acquire() {
    if (this.stopped) return false;
    if (this.isLeader()) return true;
    // Charge the entire round trip against the lease, conservatively.
    const deadline = performance.now() + this.leaseMs;
    const token = await this.state.acquireLease(this.key, this.fenceKey, this.id, this.leaseMs);
    if (token === null) return false;
    if (this.stopped || performance.now() >= deadline) {
      await this._release();
      return false;
    }
    this.fencingToken = token;
    this.deadline = deadline;
    this.leader = true;
    log("info", "leader", "leadership acquired",
      { id: this.id, fencingToken: token, backend: this.state.kind });
    this.onAcquired(this.snapshot());
    return this.isLeader();
  }
  tryAcquire() { return this._serialize(() => this._acquire()); }
  async _renew() {
    if (!this.isLeader()) return this._acquire();
    const priorDeadline = this.deadline;
    const deadline = performance.now() + this.leaseMs;
    const ok = await this.state.renewLease(this.key, this.id, this.leaseMs);
    if (!ok || this.stopped || !this.leader || performance.now() >= priorDeadline) {
      this._lose("lease not renewed before previous deadline");
      // A late successful renewal may have extended the lease, but this
      // process lost its local term. Release it before a new acquisition.
      if (ok) await this._release();
      return false;
    }
    this.deadline = deadline;
    return true;
  }
  renew() { return this._serialize(() => this._renew()); }
  tick() { return this.renew(); }
  async start() {
    if (this.timer) return this.isLeader();
    this.stopped = false;
    if (this.state.kind !== "redis") {
      log("error", "leader",
        "no REDIS_URL: leader election is PROCESS-LOCAL; run exactly 1 controller replica or set REDIS_URL",
        { id: this.id });
    }
    await this.tick();
    if (this.stopped) return false;
    this.timer = setInterval(() => this.tick(), this.heartbeatMs);
    this.timer.unref?.();
    return this.isLeader();
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this._lose("stopped");
    if (this.inFlight) await this.inFlight;
    // Even if an acquire reply was lost, release only our own lease.
    await this._release();
  }
}
module.exports = { LeaderElector };
