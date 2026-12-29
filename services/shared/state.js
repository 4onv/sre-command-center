"use strict";
/** Shared-state adapter: Redis when REDIS_URL is set, in-memory
 * fallback otherwise. This is what lets gateway/controller run
 * multi-replica: SLO snapshots, idempotency keys, action cooldowns
 * and leader locks live outside the process.
 *
 * Minimal RESP client (no npm deps): AUTH, SELECT, PING, GET,
 * SET [NX] [PX ms], INCR, PEXPIRE, DEL, RPUSH/LRANGE/LTRIM,
 * ZADD/ZRANGE, EVAL (Lua CAS/fencing/sliding-window). TLS via
 * rediss:// + REDIS_TLS_* env. One short-lived connection
 * per op keeps failure semantics simple; on any Redis error the
 * adapter degrades to memory for ordinary state operations. Election
 * uses strict atomic Redis operations and never falls back. For high-throughput production,
 * swap in ioredis behind this same interface. */
const net = require("node:net");
const tls = require("node:tls");
const fs = require("node:fs");
const { log } = require("./hardening");

class MemoryState {
  constructor() {
    this.map = new Map(); this.lists = new Map();
    this.zsets = new Map(); this.kind = "memory";
  }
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
  async del(key) {
    return this.map.delete(key) || this.lists.delete(key) || this.zsets.delete(key);
  }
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
  // Election uses an atomic lease + term operation; unlike generic state
  // operations these never degrade to a private fallback in Redis mode.
  async acquireLease(key, fenceKey, owner, ttlMs) {
    if (this._live(key)) return null;
    const token = Number(this._live(fenceKey)?.value || 0) + 1;
    if (!Number.isSafeInteger(token) || token <= 0) throw new Error("invalid fencing token");
    this.map.set(fenceKey, { value: String(token), expires: 0 });
    this.map.set(key, { value: String(owner), expires: Date.now() + ttlMs });
    return token;
  }
  async renewLease(key, owner, ttlMs) {
    if (this._live(key)?.value !== String(owner)) return false;
    this.map.set(key, { value: String(owner), expires: Date.now() + ttlMs });
    return true;
  }
  async releaseLease(key, owner) {
    if (this._live(key)?.value !== String(owner)) return false;
    return this.map.delete(key);
  }
  /** Fencing high-water mark: accept token only if >= highest seen,
   * then record it. A partitioned ex-leader replaying an old token
   * gets false — downstream answers 409 and does NOT act. Equal
   * token is the same leader retrying, so it stays accepted. */
  async fenceCheck(key, token) {
    const cur = Number((await this.get(key)) || 0);
    if (!Number.isInteger(token) || token < cur) return false;
    if (token > cur) await this.set(key, token);
    return true;
  }
  // ---- lists (incident index, audit stream) ----
  async rpush(key, value) {
    const l = this.lists.get(key) || [];
    l.push(String(value)); this.lists.set(key, l);
    return l.length;
  }
  async lrange(key, start = 0, stop = -1) {
    const l = this.lists.get(key) || [];
    const s = start < 0 ? Math.max(0, l.length + start) : start;
    const e = stop < 0 ? l.length + stop : Math.min(stop, l.length - 1);
    return e < s ? [] : l.slice(s, e + 1);
  }
  async ltrim(key, start, stop) {
    this.lists.set(key, await this.lrange(key, start, stop));
    return true;
  }
  async llen(key) { return (this.lists.get(key) || []).length; }
  // ---- sorted sets (sliding-window rate limit) ----
  _z(key) {
    let z = this.zsets.get(key);
    if (!z) { z = new Map(); this.zsets.set(key, z); }
    return z;
  }
  async zadd(key, score, member) {
    const z = this._z(key); const isNew = !z.has(member);
    z.set(member, Number(score)); return isNew ? 1 : 0;
  }
  async zremRangeByScore(key, min, max) {
    const z = this._z(key); let removed = 0;
    for (const [m, sc] of z) if (sc >= min && sc <= max) { z.delete(m); removed++; }
    return removed;
  }
  async zcard(key) { return this._z(key).size; }
  async zrange(key, start = 0, stop = -1, { withScores = false } = {}) {
    const sorted = [...this._z(key).entries()].sort((a, b) => a[1] - b[1]);
    const s = start < 0 ? Math.max(0, sorted.length + start) : start;
    const e = stop < 0 ? sorted.length + stop : Math.min(stop, sorted.length - 1);
    const slice = e < s ? [] : sorted.slice(s, e + 1);
    return withScores ? slice.flatMap(([m, sc]) => [m, String(sc)])
      : slice.map(([m]) => m);
  }
  /** Atomic sliding-window admission: prune expired, count, add
   * only if under limit. Returns {ok,count,oldest}. */
  async slidingWindowAllow(key, now, windowMs, limit, member) {
    const z = this._z(key);
    for (const [m, sc] of z) if (sc <= now - windowMs) z.delete(m);
    const count = z.size;
    const oldest = count ? Math.min(...z.values()) : null;
    if (count >= limit) return { ok: false, count, oldest };
    z.set(member, now);
    return { ok: true, count: count + 1, oldest: oldest ?? now };
  }
  async healthy() { return true; }
}

function respEncode(args) {
  return `*${args.length}\r\n` + args.map((a) => {
    const s = String(a); return `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
  }).join("");
}
/** Parse one RESP reply from buf at offset. Returns {value,next}
 * or null when only a partial reply has arrived (bulk strings and
 * arrays split across TCP chunks). Byte-accurate bulk lengths. */
function respParseAt(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const type = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf("\r\n", offset);
  if (lineEnd === -1) return null;
  const line = buf.toString("utf8", offset + 1, lineEnd);
  const next = lineEnd + 2;
  if (type === "+") return { value: line, next };
  if (type === "-") throw new Error(line);
  if (type === ":") return { value: Number(line), next };
  if (type === "$") {
    const len = Number(line);
    if (len === -1) return { value: null, next };
    if (buf.length < next + len + 2) return null;
    return { value: buf.toString("utf8", next, next + len), next: next + len + 2 };
  }
  if (type === "*") {
    const count = Number(line);
    if (count === -1) return { value: null, next };
    const items = []; let pos = next;
    for (let i = 0; i < count; i++) {
      const item = respParseAt(buf, pos);
      if (!item) return null;
      items.push(item.value); pos = item.next;
    }
    return { value: items, next: pos };
  }
  throw new Error("unexpected RESP reply");
}
function respParse(buf) {
  const parsed = respParseAt(buf, 0);
  if (!parsed) throw new Error("incomplete RESP reply");
  return parsed.value;
}
function pemOption(value) {
  if (!value) return undefined;
  if (value.includes("-----BEGIN")) return value;
  try { return fs.readFileSync(value, "utf8"); } catch { return value; }
}
/** TLS options for rediss:// (managed Redis requires it):
 * REDIS_TLS_REJECT_UNAUTHORIZED=0 dev only, REDIS_TLS_CA/CERT/KEY
 * PEM content or path (mTLS), REDIS_TLS_SERVERNAME SNI override. */
function tlsOptionsFromEnv(url, env = process.env) {
  if (url.protocol !== "rediss:") return null;
  const opts = {
    servername: env.REDIS_TLS_SERVERNAME || url.hostname,
    rejectUnauthorized: env.REDIS_TLS_REJECT_UNAUTHORIZED !== "0",
  };
  const ca = pemOption(env.REDIS_TLS_CA);
  const cert = pemOption(env.REDIS_TLS_CERT);
  const key = pemOption(env.REDIS_TLS_KEY);
  if (ca) opts.ca = ca;
  if (cert) opts.cert = cert;
  if (key) opts.key = key;
  return opts;
}

class RedisState {
  constructor(url, { timeoutMs = 2000, fallback = new MemoryState(),
                     env = process.env, tls: tlsOpts, connectImpl } = {}) {
    this.url = new URL(url); this.timeoutMs = timeoutMs;
    this.fallback = fallback; this.kind = "redis"; this.degraded = false;
    // Monotonic within this process: a successful later operation must not
    // hide a fallback during a multi-operation authoritative read.
    this.fallbackCount = 0;
    this.useTls = this.url.protocol === "rediss:";
    this.tlsOpts = tlsOpts !== undefined ? tlsOpts
      : tlsOptionsFromEnv(this.url, env);
    this.connectImpl = connectImpl || null; // injectable for tests
  }
  _connect() {
    const host = this.url.hostname;
    const port = Number(this.url.port || (this.useTls ? 6380 : 6379));
    if (this.connectImpl) {
      return this.connectImpl({ host, port, tls: this.useTls, ...(this.tlsOpts || {}) });
    }
    if (this.useTls) return tls.connect({ host, port, ...(this.tlsOpts || {}) });
    return net.createConnection({ host, port });
  }
  _cmd(args) {
    return new Promise((resolve, reject) => {
      const sock = this._connect();
      let buf = Buffer.alloc(0); let stage = 0; let settled = false;
      const queue = [];
      if (this.url.username && this.url.password) {
        queue.push(["AUTH", decodeURIComponent(this.url.username),
                    decodeURIComponent(this.url.password)]);
      } else if (this.url.password) {
        queue.push(["AUTH", decodeURIComponent(this.url.password)]);
      }
      const db = this.url.pathname.replace("/", "");
      if (db) queue.push(["SELECT", db]);
      queue.push(args);
      const timer = setTimeout(() => {
        if (!settled) { settled = true; sock.destroy(); reject(new Error("redis timeout")); }
      }, this.timeoutMs);
      const send = () => sock.write(respEncode(queue[stage]));
      // TLS: write only after handshake (secureConnect), not connect.
      sock.on(this.useTls && !this.connectImpl ? "secureConnect" : "connect", send);
      sock.on("data", (chunk) => {
        if (settled) return;
        buf = Buffer.concat([buf, chunk]);
        let parsed;
        try { parsed = respParseAt(buf, 0); }
        catch (e) { settled = true; clearTimeout(timer); sock.destroy(); reject(e); return; }
        if (!parsed) return; // partial reply
        stage += 1; buf = buf.subarray(parsed.next);
        if (stage < queue.length) send();
        else { settled = true; clearTimeout(timer); sock.end(); resolve(parsed.value); }
      });
      sock.on("error", (e) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(e); }
      });
    });
  }
  async _op(fn, fallbackFn) {
    try { const r = await fn(); this.degraded = false; return r; }
    catch (e) {
      if (!this.degraded) log("error", "state", "redis unavailable, degrading to memory", { error: String(e.message || e) });
      this.degraded = true;
      this.fallbackCount++;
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
  // A configured shared lease is a correctness boundary. Redis failure
  // must be visible to the elector, never answered from local memory.
  async _leaseOp(args) {
    try {
      const result = await this._cmd(args);
      this.degraded = false;
      return result;
    } catch (error) {
      this.degraded = true;
      throw error;
    }
  }
  async acquireLease(key, fenceKey, owner, ttlMs) {
    const script = "if redis.call('EXISTS',KEYS[1])~=0 then return 0 end " +
      "local tok=redis.call('INCR',KEYS[2]) " +
      "redis.call('SET',KEYS[1],ARGV[1],'PX',ARGV[2]); return tok";
    const token = await this._leaseOp(["EVAL", script, "2", key, fenceKey, owner, ttlMs]);
    if (token === 0) return null;
    if (!Number.isSafeInteger(token) || token <= 0) throw new Error("invalid fencing token");
    return token;
  }
  async renewLease(key, owner, ttlMs) {
    const script = "if redis.call('GET',KEYS[1])==ARGV[1] then " +
      "return redis.call('PEXPIRE',KEYS[1],ARGV[2]) else return 0 end";
    return (await this._leaseOp(["EVAL", script, "1", key, owner, ttlMs])) === 1;
  }
  async releaseLease(key, owner) {
    const script = "if redis.call('GET',KEYS[1])==ARGV[1] then " +
      "return redis.call('DEL',KEYS[1]) else return 0 end";
    return (await this._leaseOp(["EVAL", script, "1", key, owner])) === 1;
  }
  fenceCheck(key, token) {
    if (!Number.isInteger(token)) return Promise.resolve(false);
    // Lua: reject stale token, else raise high-water mark atomically.
    const script = "local cur=tonumber(redis.call('GET',KEYS[1]) or '0') " +
      "local tok=tonumber(ARGV[1]) if tok<cur then return 0 end " +
      "if tok>cur then redis.call('SET',KEYS[1],tok) end return 1";
    return this._op(async () =>
      (await this._cmd(["EVAL", script, "1", key, String(token)])) === 1,
      () => this.fallback.fenceCheck(key, token));
  }
  rpush(key, value) {
    return this._op(() => this._cmd(["RPUSH", key, String(value)]),
      () => this.fallback.rpush(key, value));
  }
  lrange(key, start = 0, stop = -1) {
    return this._op(async () =>
      (await this._cmd(["LRANGE", key, String(start), String(stop)])) || [],
      () => this.fallback.lrange(key, start, stop));
  }
  ltrim(key, start, stop) {
    return this._op(async () =>
      (await this._cmd(["LTRIM", key, String(start), String(stop)])) === "OK",
      () => this.fallback.ltrim(key, start, stop));
  }
  llen(key) {
    return this._op(() => this._cmd(["LLEN", key]),
      () => this.fallback.llen(key));
  }
  zadd(key, score, member) {
    return this._op(() => this._cmd(["ZADD", key, String(score), String(member)]),
      () => this.fallback.zadd(key, score, member));
  }
  zremRangeByScore(key, min, max) {
    return this._op(() =>
      this._cmd(["ZREMRANGEBYSCORE", key, String(min), String(max)]),
      () => this.fallback.zremRangeByScore(key, min, max));
  }
  zcard(key) {
    return this._op(() => this._cmd(["ZCARD", key]),
      () => this.fallback.zcard(key));
  }
  zrange(key, start = 0, stop = -1, { withScores = false } = {}) {
    const args = ["ZRANGE", key, String(start), String(stop)];
    if (withScores) args.push("WITHSCORES");
    return this._op(async () => (await this._cmd(args)) || [],
      () => this.fallback.zrange(key, start, stop, { withScores }));
  }
  slidingWindowAllow(key, now, windowMs, limit, member) {
    // Lua sliding log: prune, count, admit+record iff under limit.
    const script =
      "redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',ARGV[1]-ARGV[2]) " +
      "local count=redis.call('ZCARD',KEYS[1]) " +
      "local oldest=redis.call('ZRANGE',KEYS[1],0,0,'WITHSCORES') " +
      "if count>=tonumber(ARGV[3]) then return {0,count,oldest[2] or ''} end " +
      "redis.call('ZADD',KEYS[1],ARGV[1],ARGV[4]) " +
      "redis.call('PEXPIRE',KEYS[1],ARGV[2]) " +
      "return {1,count+1,oldest[2] or ARGV[1]}";
    return this._op(async () => {
      const [ok, count, oldest] = await this._cmd(
        ["EVAL", script, "1", key, String(now), String(windowMs),
         String(limit), String(member)]);
      return { ok: ok === 1, count,
               oldest: oldest === "" ? null : Number(oldest) };
    }, () => this.fallback.slidingWindowAllow(key, now, windowMs, limit, member));
  }
  async healthy() {
    try { return (await this._cmd(["PING"])) === "PONG"; } catch { return false; }
  }
}

function createState(env = process.env) {
  if (env.REDIS_URL) return new RedisState(env.REDIS_URL, { env });
  return new MemoryState();
}
module.exports = { MemoryState, RedisState, createState,
  respEncode, respParse, respParseAt, tlsOptionsFromEnv };
