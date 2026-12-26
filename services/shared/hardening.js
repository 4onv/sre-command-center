"use strict";
/** Real-world hardening primitives: auth, rate limiting, request IDs,
 * structured logs, config validation, circuit breaker, idempotency,
 * audit rotation, graceful shutdown. Zero dependencies. */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function log(level, service, msg, fields = {}) {
  const entry = { ts: new Date().toISOString(), level, service, msg, ...fields };
  (level === "error" ? console.error : console.log)(JSON.stringify(entry));
  return entry;
}
function requestId(req) {
  const incoming = req.headers["x-request-id"];
  if (typeof incoming === "string" && /^[A-Za-z0-9._-]{8,128}$/.test(incoming)) return incoming;
  return crypto.randomUUID();
}
/** Constant-time token check. Compares SHA-256 digests so length and
 * content timing do not leak. Empty configured token = auth disabled
 * (local dev only; startup logs a loud warning). */
function tokenOk(req, configured) {
  if (!configured) return true;
  const header = req.headers.authorization || "";
  const presented = header.startsWith("Bearer ") ? header.slice(7)
    : (req.headers["x-admin-token"] || "");
  if (!presented) return false;
  const a = crypto.createHash("sha256").update(String(presented)).digest();
  const b = crypto.createHash("sha256").update(String(configured)).digest();
  return crypto.timingSafeEqual(a, b);
}
function authHeaders(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}
/** Token-bucket rate limiter per key (IP). */
class RateLimiter {
  constructor({ capacity = 300, refillPerSec = 50 } = {}) {
    this.capacity = capacity; this.refillPerSec = refillPerSec;
    this.buckets = new Map();
  }
  allow(key, now = Date.now()) {
    let b = this.buckets.get(key);
    if (!b) { b = { tokens: this.capacity, ts: now }; this.buckets.set(key, b); }
    b.tokens = Math.min(this.capacity, b.tokens + ((now - b.ts) / 1000) * this.refillPerSec);
    b.ts = now;
    if (this.buckets.size > 10000) this.buckets.delete(this.buckets.keys().next().value);
    if (b.tokens < 1) return { ok: false, retryAfterSec: Math.ceil((1 - b.tokens) / this.refillPerSec) };
    b.tokens -= 1;
    return { ok: true, remaining: Math.floor(b.tokens) };
  }
}
/** Circuit breaker: closed -> open after N consecutive failures ->
 * half-open probe after cooldown -> closed on success. */
class CircuitBreaker {
  constructor({ failureThreshold = 5, cooldownMs = 10000 } = {}) {
    this.failureThreshold = failureThreshold; this.cooldownMs = cooldownMs;
    this.failures = 0; this.state = "closed"; this.openedAt = 0; this.probing = false;
  }
  canRequest(now = Date.now()) {
    if (this.state === "closed") return true;
    if (now - this.openedAt >= this.cooldownMs && !this.probing) {
      this.state = "half-open"; this.probing = true; return true;
    }
    return false;
  }
  onSuccess() { this.failures = 0; this.state = "closed"; this.probing = false; }
  onFailure(now = Date.now()) {
    this.failures += 1; this.probing = false;
    if (this.state === "half-open" || this.failures >= this.failureThreshold) {
      this.state = "open"; this.openedAt = now;
    }
  }
  snapshot() { return { state: this.state, failures: this.failures }; }
}
/** Idempotency: first caller wins the key; duplicates are told the
 * original outcome instead of re-executing (safe retries). */
class IdempotencyStore {
  constructor({ ttlMs = 3600_000, max = 5000 } = {}) {
    this.ttlMs = ttlMs; this.max = max; this.map = new Map();
  }
  claim(key, now = Date.now()) {
    const existing = this.map.get(key);
    if (existing && now - existing.ts < this.ttlMs) return { fresh: false, value: existing.value };
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.set(key, { ts: now, value: null });
    return { fresh: true };
  }
  complete(key, value) { const e = this.map.get(key); if (e) e.value = value; }
}
/** Fail-fast config validation: collect every problem, exit once. */
function validateConfig(service, checks) {
  const problems = [];
  for (const [name, value, rule] of checks) {
    const err = rule(value);
    if (err) problems.push(`${name}: ${err} (got ${JSON.stringify(value)})`);
  }
  if (problems.length) {
    log("error", service, "invalid configuration, refusing to start", { problems });
    const e = new Error(`invalid config: ${problems.join("; ")}`);
    e.code = "ECONFIG"; throw e;
  }
}
const rules = {
  port: (v) => (Number.isInteger(v) && v >= 1 && v <= 65535 ? null : "must be port 1-65535"),
  positive: (v) => (Number.isFinite(v) && v > 0 ? null : "must be > 0"),
  ratio: (v) => (Number.isFinite(v) && v > 0 && v < 1 ? null : "must be in (0,1)"),
  url: (v) => { try { new URL(v); return null; } catch { return "must be a valid URL"; } },
  token: (v) => (!v || String(v).length >= 16 ? null : "admin token must be >=16 chars when set"),
};
/** Append-only audit JSONL with size rotation (keep .1). In production
 * ship to object storage / SIEM; rotation bounds local disk. */
class AuditWriter {
  constructor(file, { maxBytes = 5 * 1024 * 1024 } = {}) {
    this.file = file; this.maxBytes = maxBytes;
  }
  write(entry) {
    if (!this.file) return false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      try {
        if (fs.statSync(this.file).size >= this.maxBytes) {
          fs.renameSync(this.file, this.file + ".1");
        }
      } catch { /* no file yet */ }
      fs.appendFileSync(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 });
      return true;
    } catch { return false; }
  }
}
/** Graceful shutdown: stop accepting, drain in-flight, force after
 * timeout. Returns a shutdown() for tests; wires SIGTERM/SIGINT. */
function gracefulShutdown(server, { service, timeoutMs = 10000, onShutdown } = {}) {
  let closing = false;
  async function shutdown(signal = "SIGTERM") {
    if (closing) return; closing = true;
    log("info", service, "graceful shutdown started", { signal });
    if (onShutdown) { try { await onShutdown(); } catch { /* best effort */ } }
    await new Promise((resolve) => {
      const force = setTimeout(resolve, timeoutMs); force.unref?.();
      server.close(() => { clearTimeout(force); resolve(); });
      server.closeIdleConnections?.();
    });
    log("info", service, "graceful shutdown complete", { signal });
  }
  if (process.env.AEGIS_NO_SIGNAL_HANDLERS !== "1") {
    process.once("SIGTERM", () => shutdown("SIGTERM").then(() => process.exit(0)));
    process.once("SIGINT", () => shutdown("SIGINT").then(() => process.exit(0)));
  }
  return { shutdown, isClosing: () => closing };
}
module.exports = { log, requestId, tokenOk, authHeaders, RateLimiter,
  CircuitBreaker, IdempotencyStore, validateConfig, rules, AuditWriter,
  gracefulShutdown };
