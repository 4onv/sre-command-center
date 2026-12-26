import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const W = require('../wow-engine.js');
const {
  digitalTwin, selfHealingLoop, predictiveAutoscaling,
  attackGraph, carbonCostOptimizer, warRoomReplay, WOW_SCENARIOS
} = W;

/* ---------------- digital twin ---------------- */

test('twin: 10 nodes with 0-100 coords, edges reference real nodes', () => {
  const t = digitalTwin();
  assert.equal(t.nodes.length, 10);
  const ids = new Set(t.nodes.map((n) => n.id));
  for (const n of t.nodes) {
    assert.ok(n.x >= 0 && n.x <= 100 && n.y >= 0 && n.y <= 100, n.id);
    assert.ok(n.label && n.tier && n.replicas >= 1);
  }
  assert.ok(t.edges.length >= 12);
  for (const e of t.edges) {
    assert.ok(ids.has(e.from) && ids.has(e.to), `${e.from}->${e.to}`);
    assert.ok(e.rps > 0);
  }
});

test('twin: deterministic for a seed, different seed differs', () => {
  assert.deepEqual(digitalTwin({ seed: 3 }), digitalTwin({ seed: 3 }));
  assert.notDeepEqual(
    digitalTwin({ seed: 3 }).frames[10],
    digitalTwin({ seed: 4 }).frames[10]
  );
});

test('twin: healthy before fault, fault service health collapses after faultAt', () => {
  const t = digitalTwin({ seed: 3, ticks: 60, faultAt: 25, faultService: 'payments' });
  assert.equal(t.frames.length, 60);
  assert.ok(t.frames[24].services.payments.health > 0.95);
  assert.ok(t.frames[32].services.payments.health < 0.25);
  assert.ok(t.frames[32].services.payments.errorRate > 0.5);
  assert.ok(t.frames[32].services.payments.p99Ms > t.frames[10].services.payments.p99Ms * 3);
});

test('twin: cascade diffuses to dependents (orders, gateway, edge) but not unrelated cache', () => {
  const t = digitalTwin();
  const min = t.summary.minHealthByService;
  assert.ok(min.orders < 0.65, `orders ${min.orders}`);
  assert.ok(min.gateway < 0.85, `gateway ${min.gateway}`);
  assert.ok(min.edge < 0.9, `edge ${min.edge}`);
  assert.ok(min.cache > 0.95, `cache should be unaffected, got ${min.cache}`);
  // Diffusion takes time: orders degrades after payments, edge last.
  const firstBelow = (id, thr) => t.frames.findIndex((f) => f.services[id].health < thr);
  assert.ok(firstBelow('payments', 0.8) < firstBelow('orders', 0.8));
  assert.ok(firstBelow('orders', 0.8) <= firstBelow('edge', 0.85));
});

test('twin: recovery after mitigation; summary blast radius and peak error sane', () => {
  const t = digitalTwin();
  assert.ok(t.summary.recoveredAt > t.summary.mitigationAt);
  assert.ok(t.frames.at(-1).services.payments.health > 0.95);
  assert.ok(t.summary.blastRadius.includes('payments'));
  assert.ok(t.summary.blastRadius.includes('orders'));
  assert.ok(!t.summary.blastRadius.includes('cache'));
  assert.ok(t.summary.peakErrorRate > 0.05 && t.summary.peakErrorRate < 1);
  for (const f of t.frames) {
    assert.ok(f.particlesHint.count > 0);
    assert.ok(f.particlesHint.errorFraction >= 0 && f.particlesHint.errorFraction <= 1);
    for (const s of Object.values(f.services)) {
      assert.ok(s.health >= 0 && s.health <= 1 && s.errorRate >= 0 && s.cpu >= 0);
    }
  }
});

test('twin: faulting the database has a wider blast radius than payments', () => {
  const db = digitalTwin({ faultService: 'db' });
  const pay = digitalTwin({ faultService: 'payments' });
  assert.ok(db.summary.blastRadius.length > pay.summary.blastRadius.length);
  assert.ok(db.summary.peakErrorRate > pay.summary.peakErrorRate);
});

/* ---------------- self-healing loop ---------------- */

test('self-healing: phases run detect -> diagnose -> remediate -> verify, with a replan', () => {
  const h = selfHealingLoop('db-connection-exhaustion');
  const firstIdx = (p) => h.events.findIndex((e) => e.phase === p);
  assert.ok(firstIdx('detect') < firstIdx('diagnose'));
  assert.ok(firstIdx('diagnose') < firstIdx('remediate'));
  assert.ok(firstIdx('remediate') < firstIdx('verify'));
  // Verify fails once, loop replans (diagnose again after first verify).
  const verifyIdx = h.events.map((e, i) => (e.phase === 'verify' ? i : -1)).filter((i) => i >= 0);
  assert.ok(h.events.slice(verifyIdx[0]).some((e) => e.phase === 'diagnose'));
  assert.ok(h.events.some((e) => /FAILED/.test(e.title)));
  const times = h.events.map((e) => e.tMin);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test('self-healing: guardrails block >=1 action; result metrics complete', () => {
  const h = selfHealingLoop();
  assert.ok(h.result.actionsBlocked >= 1);
  assert.ok(h.result.actionsExecuted >= 1);
  assert.ok(h.guardrails.some((g) => g.status === 'blocked'));
  assert.ok(h.result.mttrMin > 0 && h.result.sloBudgetSavedPct > 0);
  assert.ok(h.result.finalHealth > 0.9);
  for (const e of h.events) {
    assert.ok(['monitor', 'agent', 'system'].includes(e.actor));
    assert.ok(e.title && e.detail && e.metric && e.metric.name);
  }
});

test('self-healing: every scenario works and unknown ids fall back safely', () => {
  for (const id of W.HEALING_SCENARIOS) {
    const h = selfHealingLoop(id);
    assert.equal(h.scenarioId, id);
    assert.ok(h.result.actionsBlocked >= 1, id);
  }
  assert.equal(selfHealingLoop('nope').scenarioId, 'db-connection-exhaustion');
});

/* ---------------- predictive autoscaling ---------------- */

test('autoscaling: series lengths, spike present, deterministic', () => {
  const p = predictiveAutoscaling({ seed: 5, minutes: 180 });
  assert.equal(p.traffic.length, 180);
  assert.equal(p.reactive.replicas.length, 180);
  assert.equal(p.predictive.replicas.length, 180);
  assert.ok(Math.max(...p.traffic) > Math.min(...p.traffic) * 2.5, 'spike exists');
  assert.deepEqual(predictiveAutoscaling({ seed: 5 }), predictiveAutoscaling({ seed: 5 }));
  assert.ok(p.chartMax >= Math.max(...p.traffic));
});

test('autoscaling: predictive genuinely reduces violations vs reactive (default)', () => {
  const p = predictiveAutoscaling();
  assert.ok(p.reactive.violations > 0, 'reactive must actually violate for a fair test');
  assert.ok(p.predictive.violations < p.reactive.violations,
    `predictive ${p.predictive.violations} !< reactive ${p.reactive.violations}`);
  assert.ok(p.savings.violationReductionPct > 30);
});

test('autoscaling: predictive pre-scales before the spike peak; costs consistent', () => {
  const p = predictiveAutoscaling();
  const peakAt = p.traffic.indexOf(Math.max(...p.traffic));
  // Predictive already holds more replicas a few minutes before the peak.
  assert.ok(p.predictive.replicas[peakAt - 4] >= p.reactive.replicas[peakAt - 4]);
  for (const s of [p.reactive, p.predictive]) {
    assert.equal(s.replicaMinutes, s.replicas.reduce((a, b) => a + b, 0));
    assert.ok(s.cost > 0 && s.peakReplicas >= Math.max(...s.replicas));
  }
  assert.ok(Number.isFinite(p.savings.costDeltaPct));
});

/* ---------------- attack graph ---------------- */

test('attack graph: ~14 typed nodes, crown jewel flagged, edges well-formed', () => {
  const a = attackGraph();
  assert.equal(a.nodes.length, 14);
  const crown = a.nodes.filter((n) => n.crownJewel);
  assert.equal(crown.length, 1);
  assert.equal(crown[0].id, 'orders-db');
  const ids = new Set(a.nodes.map((n) => n.id));
  for (const n of a.nodes) {
    assert.ok(['internet', 'service', 'identity', 'data', 'control'].includes(n.type), n.id);
  }
  for (const e of a.edges) {
    assert.ok(ids.has(e.from) && ids.has(e.to));
    assert.ok(e.via && e.severity);
    assert.ok(e.exploitability > 0 && e.exploitability <= 1);
  }
});

test('attack graph: all paths run internet -> crown jewel, simple, risk-sorted', () => {
  const a = attackGraph();
  assert.ok(a.paths.length >= 10, `expected many paths, got ${a.paths.length}`);
  for (const p of a.paths) {
    assert.equal(p.nodes[0], 'internet');
    assert.equal(p.nodes.at(-1), 'orders-db');
    assert.equal(new Set(p.nodes).size, p.nodes.length, 'simple path, no cycles');
    assert.ok(p.risk > 0 && p.risk <= 100);
    assert.ok(p.weakestLink && p.weakestLink.from && p.weakestLink.to);
    // Consecutive nodes must be real edges.
    for (let i = 0; i < p.nodes.length - 1; i++) {
      assert.ok(a.edges.some((e) => e.from === p.nodes[i] && e.to === p.nodes[i + 1]),
        `${p.nodes[i]}->${p.nodes[i + 1]}`);
    }
  }
  const risks = a.paths.map((p) => p.risk);
  assert.deepEqual(risks, [...risks].sort((x, y) => y - x));
});

test('attack graph: cut set removes most paths (verified by re-walking paths)', () => {
  const a = attackGraph();
  assert.ok(a.cutSet.length >= 1 && a.cutSet.length <= 5);
  const cut = new Set(a.cutSet.map((c) => `${c.edge.from}>${c.edge.to}`));
  const surviving = a.paths.filter((p) =>
    !p.nodes.some((n, i) => i < p.nodes.length - 1 && cut.has(`${n}>${p.nodes[i + 1]}`)));
  assert.ok(surviving.length < a.paths.length, 'cut set must reduce paths');
  assert.equal(a.cutSetSummary.pathsRemaining, surviving.length);
  assert.equal(
    a.cutSet.reduce((sum, c) => sum + c.removesPaths, 0),
    a.cutSetSummary.pathsRemoved
  );
  for (const c of a.cutSet) assert.ok(c.action.length > 20 && c.effort);
});

test('attack graph: blast radius reachable sets are correct', () => {
  const a = attackGraph();
  assert.ok(a.blastRadius('internet').includes('orders-db'));
  assert.equal(a.blastRadius('orders-db').length, 0, 'crown jewel reaches nothing');
  assert.ok(a.blastRadiusByNode['service-account'].includes('secrets-store'));
  assert.ok(a.blastRadiusByNode['service-account'].includes('orders-db'));
  assert.ok(!a.blastRadiusByNode['waf'].includes('admin-laptop'));
  assert.deepEqual(a.blastRadius('does-not-exist'), []);
});

/* ---------------- carbon / cost optimizer ---------------- */

test('carbon: azure+aws regions, all labelled estimates with full fields', () => {
  const c = carbonCostOptimizer();
  assert.ok(c.regions.length >= 8);
  assert.ok(c.regions.some((r) => r.cloud === 'azure'));
  assert.ok(c.regions.some((r) => r.cloud === 'aws'));
  assert.ok(c.regions.some((r) => r.region === 'central-india'));
  for (const r of c.regions) {
    assert.equal(r.estimate, true, r.region);
    assert.ok(r.costMonthly > 0 && r.kwhMonthly > 0 && r.co2KgMonthly > 0);
    assert.ok(r.carbonIntensityGPerKwh > 0 && r.latencyMsFromIndia > 0);
    assert.ok(r.renewablePct >= 0 && r.renewablePct <= 100);
    // CO2 arithmetic: kWh * g/kWh / 1000 = kg (within rounding).
    assert.ok(Math.abs(r.kwhMonthly * r.carbonIntensityGPerKwh / 1000 - r.co2KgMonthly) < 1.5, r.region);
  }
});

test('carbon: Pareto frontier non-empty and genuinely non-dominated', () => {
  const c = carbonCostOptimizer();
  assert.ok(c.pareto.length >= 1);
  for (const id of c.pareto) {
    const r = c.regions.find((x) => x.region === id);
    assert.ok(r.pareto);
    assert.ok(!c.regions.some((o) => o !== r &&
      o.costMonthly <= r.costMonthly && o.co2KgMonthly <= r.co2KgMonthly &&
      (o.costMonthly < r.costMonthly || o.co2KgMonthly < r.co2KgMonthly)),
      `${id} is dominated but on frontier`);
  }
});

test('carbon: cheapest/greenest/balanced recommendations with rationale', () => {
  const c = carbonCostOptimizer();
  const minCost = Math.min(...c.regions.map((r) => r.costMonthly));
  const minCo2 = Math.min(...c.regions.map((r) => r.co2KgMonthly));
  assert.equal(c.recommendation.cheapest.costMonthly, minCost);
  assert.equal(c.recommendation.greenest.co2KgMonthly, minCo2);
  const b = c.recommendation.balanced;
  assert.ok(b.region && b.rationale.length > 60);
  assert.match(b.rationale, /latency/i);
  assert.match(b.rationale, /carbon|CO2/i);
  // Balanced should not be a high-latency region when closer options exist.
  assert.ok(b.latencyMsFromIndia <= 80, `balanced latency ${b.latencyMsFromIndia}`);
});

test('carbon: scaling inputs scales cost and emissions monotonically', () => {
  const small = carbonCostOptimizer({ requestsPerDay: 100000, computeHours: 100, storageGb: 50 });
  const big = carbonCostOptimizer({ requestsPerDay: 5000000, computeHours: 2000, storageGb: 2000 });
  assert.ok(big.recommendation.cheapest.costMonthly > small.recommendation.cheapest.costMonthly);
  assert.ok(big.regions[0].co2KgMonthly > small.regions[0].co2KgMonthly);
});

/* ---------------- war-room replay ---------------- */

test('war room: events sorted, all six streams present, frames scrub-able', () => {
  const w = warRoomReplay('bad-deploy', 9);
  const times = w.events.map((e) => e.tMin);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  const streams = new Set(w.events.map((e) => e.stream));
  for (const s of ['agent', 'chaos', 'logs', 'traces', 'metrics', 'comms']) {
    assert.ok(streams.has(s), `missing stream ${s}`);
  }
  assert.ok(w.frames.length >= 15);
  assert.equal(w.frames[0].tMin, 0);
  assert.equal(w.frames.at(-1).tMin, w.summary.durationMin);
  for (const f of w.frames) {
    assert.ok(f.errorRate >= 0 && f.p99Ms > 0 && f.activeAgents >= 1);
    assert.ok(f.health >= 0 && f.health <= 1 && f.logErrors >= 0);
  }
});

test('war room: error curve rises then recovers; summary complete; deterministic', () => {
  const w = warRoomReplay('bad-deploy', 9);
  const peak = Math.max(...w.frames.map((f) => f.errorRate));
  assert.ok(peak > 0.1);
  assert.ok(w.frames.at(-1).errorRate < peak / 4, 'recovered by end');
  assert.ok(w.summary.rootCause.length > 30);
  assert.ok(w.summary.mttrMin > 0 && w.summary.mttrMin <= w.summary.durationMin);
  assert.deepEqual(warRoomReplay('bad-deploy', 9), warRoomReplay('bad-deploy', 9));
});

test('war room: all five scenarios replay with sorted events and streams', () => {
  assert.deepEqual(
    [...W.WAR_ROOM_SCENARIOS].sort(),
    ['az-outage', 'bad-deploy', 'cert-expiry', 'db-connection-exhaustion', 'memory-leak']
  );
  for (const id of W.WAR_ROOM_SCENARIOS) {
    const w = warRoomReplay(id);
    assert.equal(w.scenarioId, id);
    const times = w.events.map((e) => e.tMin);
    assert.deepEqual(times, [...times].sort((a, b) => a - b), id);
    assert.ok(new Set(w.events.map((e) => e.stream)).size >= 5, id);
    assert.ok(w.summary.peakErrorRate > 0.03, id);
  }
  assert.equal(warRoomReplay('unknown').scenarioId, 'bad-deploy');
});

/* ---------------- catalogue / honesty ---------------- */

test('WOW_SCENARIOS catalogue covers every engine capability', () => {
  assert.ok(WOW_SCENARIOS.length >= 7);
  const kinds = new Set(WOW_SCENARIOS.map((s) => s.kind));
  for (const k of ['digitalTwin', 'selfHealingLoop', 'predictiveAutoscaling',
    'attackGraph', 'carbonCostOptimizer', 'warRoomReplay']) {
    assert.ok(kinds.has(k), `missing kind ${k}`);
    assert.equal(typeof W[k], 'function');
  }
  for (const s of WOW_SCENARIOS) assert.ok(s.id && s.title && s.description);
});

test('all outputs are labelled simulated (honest data)', () => {
  assert.equal(digitalTwin().simulated, true);
  assert.equal(selfHealingLoop().simulated, true);
  assert.equal(predictiveAutoscaling().simulated, true);
  assert.equal(attackGraph().simulated, true);
  assert.equal(carbonCostOptimizer().simulated, true);
  assert.equal(warRoomReplay().simulated, true);
});
