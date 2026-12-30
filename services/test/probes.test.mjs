import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const targets = [
  ["orders", "/orders", ["/live", "/ready", "/health"]],
  ["gateway", "/not-found", ["/live", "/ready"]],
  ["controller", "/not-found", ["/live", "/ready"]],
];

async function childServer(name, env) {
  const child = spawn(process.execPath, ["-e", `
    const {server} = require('./services/${name}/server.js');
    server.listen(0, '127.0.0.1', () => console.log('PROBE_PORT=' + server.address().port));
  `], { cwd: root, env: { ...process.env, AEGIS_NO_SIGNAL_HANDLERS: "1",
    AEGIS_ADMIN_TOKEN: "local-test-not-a-secret", AUDIT_LOG: "",
    REDIS_URL: "", RATE_LIMIT_CAPACITY: "2", RATE_LIMIT_REFILL_PER_SEC: "0.1", ...env },
    stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", d => { stderr += d; });
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server startup timed out: " + stderr)), 5000);
      child.once("exit", () => { clearTimeout(timer); reject(new Error("server exited: " + stderr)); });
      child.once("error", err => { clearTimeout(timer); reject(err); });
      lines.on("line", line => {
        const match = line.match(/^PROBE_PORT=(\d+)$/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    return { base: 'http://127.0.0.1:' + port, close: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
      }
      lines.close();
    }};
  } catch (err) { child.kill("SIGKILL"); lines.close(); throw err; }
}

for (const [name, business, probes] of targets) {
  test(`${name}: local probes do not touch a stalled Redis socket`, { timeout: 15000 }, async () => {
    const sockets = new Set();
    let connections = 0;
    const blackhole = net.createServer(socket => {
      connections++; sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      // TCP accepts, but Redis never responds.
    });
    blackhole.listen(0, "127.0.0.1");
    await once(blackhole, "listening");
    let child;
    try {
      child = await childServer(name, {REDIS_URL: "redis://127.0.0.1:" + blackhole.address().port});
      for (const p of probes) {
        for (const method of ["GET", "HEAD"]) {
          const response = await fetch(child.base + p, {method, signal: AbortSignal.timeout(1000)});
          assert.equal(response.status, 200, method + " " + p);
          await response.text();
        }
      }
      assert.equal(connections, 0, "local probes must not depend on Redis");
      const response = await fetch(child.base + business, {signal: AbortSignal.timeout(4000)});
      assert.notEqual(response.status, 429);
      await response.text();
      assert.ok(connections > 0, "ordinary traffic still consults distributed admission");
    } finally {
      await child?.close();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => blackhole.close(resolve));
    }
  });
}

for (const [name, business, probes] of targets.slice(0, 2)) {
  test(`${name}: quota exhaustion cannot make a healthy process fail its probes`, async () => {
    const child = await childServer(name, {});
    try {
      for (let i = 0; i < 3; i++) {
        const response = await fetch(child.base + business);
        assert.equal(response.status === 429, i === 2);
        await response.text();
      }
      for (const p of probes) {
        const response = await fetch(child.base + p);
        assert.equal(response.status, 200, p);
        await response.text();
      }
      const denied = await fetch(child.base + business);
      assert.equal(denied.status, 429);
      assert.ok(denied.headers.get("retry-after"));
      await denied.text();
      for (const route of ["/metrics", "/chaos", ...(name === "gateway" ? ["/health", "/status"] : [])]) {
        const limited = await fetch(child.base + route);
        assert.equal(limited.status, 429, route + " must remain rate limited");
        await limited.text();
      }
      const post = await fetch(child.base + "/live", {method: "POST"});
      assert.equal(post.status, 429, "only read-only probe methods are exempt");
      await post.text();
    } finally { await child.close(); }
  });
}
