"use strict";
/** Distributed sliding-window rate limiter backed by shared state
 * (Redis sorted set, Lua admission: prune + count + record in one
 * atomic step). Every replica counts against the SAME quota, and
 * the window truly slides — no fixed-window 2x burst across a
 * boundary. Without Redis the adapter degrades to memory, still
 * correct for a single replica. Member ids are unique per request
 * so concurrent admissions never collapse into one entry. */
const crypto = require("node:crypto");

class DistributedRateLimiter {
  constructor(state, { scope = "global", limit = 1200, windowMs = 6000 } = {}) {
    this.state = state; this.scope = scope;
    this.limit = limit; this.windowMs = windowMs;
  }
  async allow(key, now = Date.now()) {
    const redisKey = `aegis:rl:${this.scope}:${key}`;
    const member = `${now}-${crypto.randomUUID()}`;
    const { ok, count, oldest } = await this.state.slidingWindowAllow(
      redisKey, now, this.windowMs, this.limit, member);
    if (!ok) {
      // Retry when the oldest in-window request ages out.
      const retryAfterSec = Math.max(1,
        Math.ceil(((oldest ?? now) + this.windowMs - now) / 1000));
      return { ok: false, count, limit: this.limit, retryAfterSec };
    }
    return { ok: true, count, limit: this.limit,
             remaining: Math.max(0, this.limit - count) };
  }
}
// Local Kubernetes probes must remain independent of the business
// quota and Redis availability. Only cheap, read-only process checks
// qualify; aggregate health and metrics can perform dependency I/O.
function isLocalProbe(method, path, { localHealth = false } = {}) {
  return (method === "GET" || method === "HEAD") &&
    (path === "/live" || path === "/ready" || (localHealth && path === "/health"));
}
module.exports = { DistributedRateLimiter, isLocalProbe };
