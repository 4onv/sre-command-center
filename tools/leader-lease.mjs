/** Real Redis lease safety regression. Fault injection denies the controller's
 * connection (not the server): no local fallback may elect a leader. */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { RedisState } = require("../services/shared/state");
const { LeaderElector } = require("../services/shared/leader");
const url = new URL(process.env.LEASE_TEST_REDIS_URL || "redis://127.0.0.1:16379/14");
assert.equal(url.hostname, "127.0.0.1", "dedicated loopback Redis only");
const prefix = "aegis:lease-test:" + crypto.randomUUID();
const key = prefix + ":owner", fenceKey = prefix + ":fence";
const leaseMs = 800;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const control = new RedisState(url);
assert.equal(await control.healthy(), true, "real Redis required");
let partitioned = false;
const client = () => new RedisState(url, { timeoutMs: 200, connectImpl: ({ host, port }) => {
  if (partitioned) throw new Error("injected connection partition");
  return net.createConnection({ host, port });
}});
const a = new LeaderElector(client(), { id: "a", key, fenceKey, leaseMs });
const b = new LeaderElector(client(), { id: "b", key, fenceKey, leaseMs });
try {
  assert.deepEqual(await Promise.all([a.tryAcquire(), b.tryAcquire()]).then(r => r.sort()), [false, true]);
  const leader = a.isLeader() ? a : b, follower = leader === a ? b : a;
  const first = leader.fencingToken;
  partitioned = true;
  await Promise.all([leader.tick(), follower.tick()]);
  assert.equal(leader.isLeader(), false, "partitioned leader must step down");
  assert.equal(follower.isLeader(), false, "partitioned follower must NOT self-elect");
  assert.equal(await control.get(fenceKey), String(first), "no local fencing counter");
  await sleep(leaseMs + 100);
  partitioned = false;
  assert.equal(await follower.tryAcquire(), true, "recover after lease expiry");
  assert.ok(follower.fencingToken > first, "new authoritative fencing term");
  assert.equal(await leader.tryAcquire(), false);
  await sleep(leaseMs + 100);
  assert.equal(follower.isLeader(), false, "expired local deadline must block work without heartbeat");
  assert.equal(await leader.tryAcquire(), true);
  assert.ok(leader.fencingToken > first);
  console.log("PASS: real Redis partition denies both controllers, takeover increases fence, expired lease cannot act");
} finally {
  partitioned = false;
  await Promise.all([a.stop(), b.stop()]);
  await control.del(key);
  await control.del(fenceKey);
}
