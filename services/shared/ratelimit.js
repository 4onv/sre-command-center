"use strict";
/** Distributed fixed-window rate limiter backed by shared state
 * (Redis INCR + PEXPIRE). Every gateway/service replica counts
 * against the SAME quota, unlike the per-process token bucket.
 * Without Redis the state adapter degrades to memory, which is
 * still correct for a single replica. Fixed window can allow a
 * 2x burst across a window boundary — acceptable for abuse
 * control; use a sliding window / GCRA if exactness matters. */
class DistributedRateLimiter {
  constructor(state, { scope = "global", limit = 1200, windowMs = 6000 } = {}) {
    this.state = state; this.scope = scope;
    this.limit = limit; this.windowMs = windowMs;
  }
  async allow(key, now = Date.now()) {
    const window = Math.floor(now / this.windowMs);
    const redisKey = `aegis:rl:${this.scope}:${key}:${window}`;
    const count = await this.state.incr(redisKey, this.windowMs);
    if (count > this.limit) {
      const retryAfterSec = Math.max(1,
        Math.ceil(((window + 1) * this.windowMs - now) / 1000));
      return { ok: false, count, limit: this.limit, retryAfterSec };
    }
    return { ok: true, count, limit: this.limit, remaining: this.limit - count };
  }
}
module.exports = { DistributedRateLimiter };
