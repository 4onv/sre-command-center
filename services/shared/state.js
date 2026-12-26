"use strict";
/** Shared-state adapter: Redis when REDIS_URL is set, in-memory
 * fallback otherwise. This is what lets gateway/controller run
 * multi-replica: SLO snapshots, idempotency keys, action cooldowns
 * and leader locks live outside the process.
 *
 * Minimal RESP client (no npm deps): AUTH, SELECT, PING, GET,
 * SET [NX] [PX ms], INCR, PEXPIRE, DEL. One short-lived connection
 * per op keeps failure semantics simple; on any Redis error the
 * adapter degrades to memory and reports healthy=false (never
 * throws into the request path). For high-throughput production,
 * swap in ioredis behind this same interface. */
const net = require("node:net");
const { log } = require("./hardening");

class MemoryState {
  constructor() { this.map = new Map(); this.kind = "memory"; }
  _live(key) {
    const e = this.map.get(key);
    if (!e) return null;
    if (e.expires && Date.now() > e.expires) { this.map.delete(key); return null; }
    return e;
  }
  async get(key) { const e = this._live(key); return e ? e.value : null; }
  async set(key, value, { ttlMs, nx } = {}) {
    if (nx && this._live(key)) return false;
    this.map.set(key, { value: String(value), expires: ttlMs ? Date.now() + ttlMs : 0 });
    return true;
  }
  async incr(key, ttlMs) {
    const cur = Number((await this.get(key)) || 0) + 1;
    await this.set(key, cur, { ttlMs });
    return cur;
  }
  async del(key) { return this.map.delete(key); }
  /** Compare-and-set: set only if current value matches expected
   * (leader lease renewal). Compare-and-del: release own lease. */
  async compareAndSet(key, expected, value, ttlMs) {
    const cur = await this.get(key);
    if (cur !== String(expected)) return false;
    return this.set(key, value, { ttlMs });
  }
  async compareAndDel(key, expected) {
    const cur = await this.get(key);
    if (cur !== String(expected)) return false;
    return this.del(key);
  }
  async healthy() { return true; }
}

function respEncode(args) {
  return `*${args.length}\r\n` + args.map((a) => {
    const s = String(a); return `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
  }).join("");
}
function respParse(buf) {
  const s = buf.toString("utf8");
  if (s.startsWith("+")) return s.slice(1, s.indexOf("\r\n"));
  if (s.startsWith("-")) throw new Error(s.slice(1, s.indexOf("\r\n")));
  if (s.startsWith(":")) return Number(s.slice(1, s.indexOf("\r\n")));
  if (s.startsWith("$")) {
    const end = s.indexOf("\r\n");
    const len = Number(s.slice(1, end));
    if (len === -1) return null;
    return s.slice(end + 2, end + 2 + len);
  }
  throw new Error("unexpected RESP reply");
}

class RedisState {
  constructor(url, { timeoutMs = 2000, fallback = new MemoryState() } = {}) {
    this.url = new URL(url); this.timeoutMs = timeoutMs;
    this.fallback = fallback; this.kind = "redis"; this.degraded = false;
  }
  _cmd(args) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({
        host: this.url.hostname, port: Number(this.url.port || 6379),
      });
      let buf = Buffer.alloc(0); let stage = 0;
      const queue = [];
      if (this.url.password) queue.push(["AUTH", decodeURIComponent(this.url.password)]);
      const db = this.url.pathname.replace("/", "");
      if (db) queue.push(["SELECT", db]);
      queue.push(args);
      const timer = setTimeout(() => { sock.destroy(); reject(new Error("redis timeout")); }, this.timeoutMs);
      sock.on("connect", () => sock.write(respEncode(queue[0])));
      sock.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!buf.includes("\r\n")) return;
        // Bulk strings may arrive split; wait for full payload.
        const head = buf.toString("utf8", 0, Math.min(buf.length, 64));
        if (head.startsWith("$")) {
          const end = head.indexOf("\r\n"); const len = Number(head.slice(1, end));
          if (len >= 0 && buf.length < end + 2 + len + 2) return;
        }
        try {
          const reply = respParse(buf);
          stage += 1; buf = Buffer.alloc(0);
          if (stage < queue.length) sock.write(respEncode(queue[stage]));
          else { clearTimeout(timer); sock.end(); resolve(reply); }
        } catch (e) { clearTimeout(timer); sock.destroy(); reject(e); }
      });
      sock.on("error", (e) => { clearTimeout(timer); reject(e); });
    });
  }
  async _op(fn, fallbackFn) {
    try { const r = await fn(); this.degraded = false; return r; }
    catch (e) {
      if (!this.degraded) log("error", "state", "redis unavailable, degrading to memory", { error: String(e.message || e) });
      this.degraded = true;
      return fallbackFn();
    }
  }
  get(key) { return this._op(() => this._cmd(["GET", key]), () => this.fallback.get(key)); }
  set(key, value, { ttlMs, nx } = {}) {
    const args = ["SET", key, String(value)];
    if (nx) args.push("NX");
    if (ttlMs) args.push("PX", String(ttlMs));
    return this._op(async () => (await this._cmd(args)) === "OK",
      () => this.fallback.set(key, value, { ttlMs, nx }));
  }
  incr(key, ttlMs) {
    return this._op(async () => {
      const v = await this._cmd(["INCR", key]);
      if (ttlMs) await this._cmd(["PEXPIRE", key, String(ttlMs)]);
      return v;
    }, () => this.fallback.incr(key, ttlMs));
  }
  del(key) { return this._op(async () => (await this._cmd(["DEL", key])) > 0, () => this.fallback.del(key)); }
  compareAndSet(key, expected, value, ttlMs) {
    // Lua CAS: atomic check-and-extend, the only safe lease renewal.
    const script = "if redis.call('GET',KEYS[1])==ARGV[1] then " +
      "redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]); return 1 else return 0 end";
    return this._op(async () =>
      (await this._cmd(["EVAL", script, "1", key, String(expected),
        String(value), String(ttlMs || 15000)])) === 1,
      () => this.fallback.compareAndSet(key, expected, value, ttlMs));
  }
  compareAndDel(key, expected) {
    const script = "if redis.call('GET',KEYS[1])==ARGV[1] then " +
      "return redis.call('DEL',KEYS[1]) else return 0 end";
    return this._op(async () =>
      (await this._cmd(["EVAL", script, "1", key, String(expected)])) === 1,
      () => this.fallback.compareAndDel(key, expected));
  }
  async healthy() {
    try { return (await this._cmd(["PING"])) === "PONG"; } catch { return false; }
  }
}

function createState(env = process.env) {
  if (env.REDIS_URL) return new RedisState(env.REDIS_URL);
  return new MemoryState();
}
module.exports = { MemoryState, RedisState, createState, respEncode, respParse };
