import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const platform = require('../platform.js');
const {
  SERVICES, simulateTopology, chaosExperiment, hpaSimulate,
  gitopsState, gitopsDiff, argocdApplicationYaml,
  evaluatePolicy, cloudCost, incidentCommander
} = platform;

/* ---------------- topology ---------------- */

test('SERVICES: 8 services with the specified dependency graph', () => {
  assert.equal(SERVICES.length, 8);
  const byName = Object.fromEntries(SERVICES.map((s) => [s.name, s]));
  assert.deepEqual(byName['api-gateway'].deps, ['auth', 'orders', 'search']);
  assert.deepEqual(byName['orders'].deps, ['payments', 'inventory', 'notifications']);
  assert.deepEqual(byName['payments'].deps, ['auth']);
  assert.deepEqual(byName['search'].deps, ['inventory']);
  assert.deepEqual(byName['worker'].deps, ['inventory', 'notifications']);
  for (const s of SERVICES) {
    assert.ok(s.replicas >= 1 && s.baseLatencyMs > 0 && s.tier && s.az);
    for (const d of s.deps) assert.ok(byName[d], `dep ${d} exists`);
  }
});

test('topology: no failure => all healthy, empty blast radius', () => {
  const r = simulateTopology({ ticks: 20, failures: {} });
  assert.equal(r.ticks.length, 20);
  assert.deepEqual(r.blastRadius, []);
  assert.equal(r.summary.affectedCount, 0);
  assert.ok(r.summary.peakErrorRate < 0.01);
  assert.ok(r.summary.minAvailability > 99);
  for (const t of r.ticks) {
    for (const svc of Object.values(t.services)) {
      assert.equal(svc.health, 'healthy');
    }
  }
});

test('topology: inventory failure cascades to dependents (blast radius)', () => {
  const r = simulateTopology({ ticks: 20, failures: { inventory: 1 } });
  for (const name of ['orders', 'search', 'worker', 'api-gateway']) {
    assert.ok(r.blastRadius.includes(name), `${name} in blast radius`);
  }
  assert.ok(!r.blastRadius.includes('inventory')); // directly failed, not blast
  assert.ok(!r.blastRadius.includes('auth')); // unrelated leaf unaffected
  assert.ok(r.summary.affectedCount >= 5);
  assert.ok(r.summary.peakErrorRate > 0.05);
  const worst = r.ticks.reduce((a, b) =>
    a.systemErrorRate > b.systemErrorRate ? a : b);
  assert.equal(worst.services['inventory'].health, 'down');
  // Fully down at the height of the fault: zero available replicas.
  assert.equal(Math.min(...r.ticks.map((t) => t.services['inventory'].replicas)), 0);
});

test('topology: deterministic and recovers after mitigation', () => {
  const a = simulateTopology({ ticks: 20, failures: { payments: 0.9 } });
  const b = simulateTopology({ ticks: 20, failures: { payments: 0.9 } });
  assert.deepEqual(a, b);
  const last = a.ticks[a.ticks.length - 1];
  assert.ok(last.systemErrorRate < a.summary.peakErrorRate);
  assert.ok(last.availability > a.summary.minAvailability);
});

test('topology: higher traffic raises CPU; severity is clamped', () => {
  const low = simulateTopology({ ticks: 5, trafficMultiplier: 0.5 });
  const high = simulateTopology({ ticks: 5, trafficMultiplier: 3 });
  assert.ok(
    high.ticks[4].services['api-gateway'].cpu >
    low.ticks[4].services['api-gateway'].cpu);
  const clamped = simulateTopology({ ticks: 5, failures: { auth: 5 } });
  assert.ok(clamped.ticks.every((t) => t.systemErrorRate <= 1));
});

/* ---------------- chaos ---------------- */

test('chaos: every fault returns timeline, mitigations and SLO impact', () => {
  for (const fault of ['pod-kill', 'az-failure', 'latency', 'packet-loss',
    'db-failover', 'noisy-neighbor']) {
    const r = chaosExperiment({ fault, target: 'orders', durationMin: 10 });
    assert.equal(r.fault, fault);
    assert.ok(r.timeline.length >= 5);
    assert.equal(r.timeline[0].tMin, 0);
    assert.ok(r.timeline.some((e) => /circuit breaker|HPA|backoff|queue|failover|ReplicaSet|Load balancer/i.test(e.event + e.detail)));
    assert.ok(r.mitigations.length >= 3);
    assert.ok(r.recoveryMin > 0);
    assert.ok(r.sloImpact.errorBudgetConsumedPct > 0);
    assert.ok(r.verdict.length > 0);
    const times = r.timeline.map((e) => e.tMin);
    assert.deepEqual(times, [...times].sort((x, y) => x - y));
  }
});

test('chaos: AZ failure burns far more budget than a pod kill', () => {
  const pod = chaosExperiment({ fault: 'pod-kill', durationMin: 10 });
  const az = chaosExperiment({ fault: 'az-failure', durationMin: 10 });
  assert.ok(az.sloImpact.errorBudgetConsumedPct >
    pod.sloImpact.errorBudgetConsumedPct * 3);
  assert.ok(az.sloImpact.burnRate > pod.sloImpact.burnRate);
  assert.ok(az.recoveryMin > pod.recoveryMin);
});

test('chaos: SLO math against a 30-day 99.9% budget (43.2 min)', () => {
  const r = chaosExperiment({ fault: 'pod-kill', durationMin: 10, sloTarget: 99.9 });
  const expectedPct = r.sloImpact.downtimeEquivalentMin / 43.2 * 100;
  assert.ok(Math.abs(r.sloImpact.errorBudgetConsumedPct - expectedPct) < 0.1);
  // A stricter SLO makes the same experiment consume more budget.
  const strict = chaosExperiment({ fault: 'pod-kill', durationMin: 10, sloTarget: 99.99 });
  assert.ok(strict.sloImpact.errorBudgetConsumedPct >
    r.sloImpact.errorBudgetConsumedPct);
});

test('chaos: unknown fault throws', () => {
  assert.throws(() => chaosExperiment({ fault: 'meteor-strike' }), RangeError);
});

/* ---------------- HPA ---------------- */

test('hpa: scales up to meet peak and reports cost', () => {
  const r = hpaSimulate({});
  assert.equal(r.points.length, 61);
  // 2000 rps / (150 rps/pod * 60% target) = 22.2 -> 23 replicas
  assert.equal(r.peakReplicas, 23);
  assert.ok(r.avgReplicas > 2 && r.avgReplicas < r.peakReplicas);
  const expectedCost = r.avgReplicas * 1 * 0.05; // 60 min = 1 hour
  assert.ok(Math.abs(r.costUsd - expectedCost) < 0.01);
  assert.ok(r.scaleEvents.some((e) => e.reason.startsWith('scale-up')));
  assert.equal(r.throttledRps, 0);
  const peakPoint = r.points.find((p) => p.replicas === r.peakReplicas);
  assert.ok(peakPoint.cpuPct <= 65);
});

test('hpa: scale-down waits out the 5-minute stabilization window', () => {
  const r = hpaSimulate({ durationMin: 60, rampMin: 10 });
  // Hold ends at t=50; desired drops during ramp-down but replicas must
  // still be at peak a couple of minutes later (window not yet elapsed).
  assert.equal(r.points[50].replicas, r.peakReplicas);
  assert.equal(r.points[52].replicas, r.peakReplicas);
  // Eventually it does scale down, and every scale-down cites the window.
  assert.ok(r.points[60].replicas < r.peakReplicas);
  const downs = r.scaleEvents.filter((e) => e.to < e.from);
  assert.ok(downs.length >= 1);
  assert.ok(downs.every((e) => e.reason.includes('stabilization')));
  assert.ok(downs[0].t >= 55);
});

test('hpa: maxReplicas cap causes throttling at peak', () => {
  const r = hpaSimulate({ maxReplicas: 5 });
  assert.equal(r.peakReplicas, 5);
  assert.ok(r.throttledRps > 0); // 2000 rps vs 5*150 capacity
  assert.ok(r.points.some((p) => p.cpuPct > 100));
});

test('hpa: flat traffic stays at min replicas, no scale events', () => {
  const r = hpaSimulate({ baseRps: 100, peakRps: 100, minReplicas: 2 });
  assert.equal(r.peakReplicas, 2);
  assert.deepEqual(r.scaleEvents, []);
});

/* ---------------- GitOps ---------------- */

test('gitops: drift detection finds image/replica diffs, missing and orphaned', () => {
  const { desired, live } = gitopsState();
  const r = gitopsDiff(desired, live);
  assert.equal(r.summary.outOfSync, 2); // api-gateway image, orders replicas
  assert.equal(r.summary.missing, 1); // ConfigMap deleted
  assert.equal(r.summary.orphaned, 1); // debug-tools
  assert.equal(r.summary.synced, desired.length - 3);
  assert.equal(r.summary.syncStatus, 'OutOfSync');

  const api = r.resources.find((x) => x.name === 'api-gateway' && x.kind === 'Deployment');
  assert.equal(api.status, 'OutOfSync');
  assert.deepEqual(api.diffs, [{
    field: 'image', desired: 'aegisops/api-gateway:1.4.2',
    live: 'aegisops/api-gateway:1.4.0'
  }]);
  const cm = r.resources.find((x) => x.kind === 'ConfigMap');
  assert.equal(cm.status, 'Missing');
  const orphan = r.resources.find((x) => x.name === 'debug-tools');
  assert.equal(orphan.status, 'Orphaned');
});

test('gitops: sync plan is wave-ordered with prune last', () => {
  const r = gitopsDiff(...Object.values(gitopsState()));
  const waves = r.syncPlan.map((w) => w.wave);
  assert.deepEqual(waves, [...waves].sort((a, b) => a - b));
  const allActions = r.syncPlan.flatMap((w) => w.actions);
  assert.ok(allActions.some((a) => a.action === 'Create' && a.kind === 'ConfigMap'));
  assert.ok(allActions.some((a) => a.action === 'Apply' && a.name === 'orders'));
  const last = r.syncPlan[r.syncPlan.length - 1];
  assert.ok(last.actions.every((a) => a.action === 'Prune'));
  // ConfigMap wave (-1) is applied before Deployments wave (0).
  assert.ok(r.syncPlan[0].wave < 0);
});

test('gitops: identical desired/live is fully Synced with empty plan', () => {
  const { desired } = gitopsState();
  const r = gitopsDiff(desired, JSON.parse(JSON.stringify(desired)));
  assert.equal(r.summary.synced, desired.length);
  assert.equal(r.summary.syncStatus, 'Synced');
  assert.equal(r.summary.health, 'Healthy');
  assert.deepEqual(r.syncPlan, []);
  // gitopsState returns fresh copies (mutating one call does not leak).
  const a = gitopsState(); a.desired[0].name = 'mutated';
  assert.notEqual(gitopsState().desired[0].name, 'mutated');
});

test('argocd yaml: automated prune/selfHeal, retry backoff, repo + path', () => {
  const yaml = argocdApplicationYaml({});
  assert.match(yaml, /kind: Application/);
  assert.match(yaml, /prune: true/);
  assert.match(yaml, /selfHeal: true/);
  assert.match(yaml, /repoURL: https:\/\/github\.com\/Subhasis0007\/sre-command-center/);
  assert.match(yaml, /path: deploy\/helm\/aegisops/);
  assert.match(yaml, /namespace: aegisops/);
  assert.match(yaml, /backoff:/);
  assert.match(yaml, /sync-wave/);
  const custom = argocdApplicationYaml({ name: 'shop', namespace: 'shop-prod' });
  assert.match(custom, /name: shop/);
  assert.match(custom, /namespace: shop-prod/);
});

/* ---------------- policy ---------------- */

const GOOD_SPEC = {
  image: 'aegisops/orders:2.1.0', replicas: 3,
  cpuRequest: '250m', memRequest: '256Mi',
  cpuLimit: '500m', memLimit: '512Mi',
  runAsRoot: false, privileged: false,
  publicIngress: true, tlsEnabled: true,
  secretsInEnv: false, readOnlyRootFs: true,
  networkPolicy: true, serviceAccount: 'orders-sa',
  probes: { liveness: true, readiness: true }
};

test('policy: a hardened spec passes everything with score 100', () => {
  const r = evaluatePolicy(GOOD_SPEC);
  assert.equal(r.score, 100);
  assert.equal(r.failed, 0);
  assert.equal(r.passed, r.results.length);
  assert.match(r.kyvernoYaml, /All policies pass/);
});

test('policy: a bad spec fails critical rules and emits Kyverno policy', () => {
  const r = evaluatePolicy({
    image: 'myapp:latest', replicas: 1,
    runAsRoot: true, privileged: true,
    publicIngress: true, tlsEnabled: false,
    secretsInEnv: true, readOnlyRootFs: false,
    networkPolicy: false, serviceAccount: 'default', probes: false
  });
  assert.ok(r.score < 30);
  assert.ok(r.failed >= 10);
  const byId = Object.fromEntries(r.results.map((x) => [x.id, x]));
  for (const id of ['no-latest-tag', 'non-root', 'not-privileged',
    'tls-public-ingress', 'no-secrets-in-env', 'min-replicas']) {
    assert.equal(byId[id].pass, false, id);
    assert.ok(byId[id].remediation.length > 0);
  }
  assert.match(r.kyvernoYaml, /kind: ClusterPolicy/);
  assert.match(r.kyvernoYaml, /no-latest-tag/);
  assert.match(r.verdict, /Blocked/);
});

test('policy: TLS rule only bites for public ingress; digest counts as pinned', () => {
  const priv = evaluatePolicy({ ...GOOD_SPEC, publicIngress: false, tlsEnabled: false });
  assert.equal(priv.results.find((x) => x.id === 'tls-public-ingress').pass, true);
  const digest = evaluatePolicy({
    ...GOOD_SPEC, image: 'aegisops/orders@sha256:abcdef0123456789'
  });
  assert.equal(digest.results.find((x) => x.id === 'pinned-image').pass, true);
  const untagged = evaluatePolicy({ ...GOOD_SPEC, image: 'aegisops/orders' });
  assert.equal(untagged.results.find((x) => x.id === 'no-latest-tag').pass, false);
});

/* ---------------- cloud cost ---------------- */

test('cost: totals equal the sum of line items; savings math is consistent', () => {
  const r = cloudCost({});
  for (const cloud of [r.azure, r.aws]) {
    const sum = cloud.lineItems.reduce((a, i) => a + i.monthly, 0);
    assert.ok(Math.abs(cloud.total - sum) < 0.01);
    assert.ok(cloud.lineItems.length >= 6);
  }
  const cheaperTotal = Math.min(r.azure.total, r.aws.total);
  const pricierTotal = Math.max(r.azure.total, r.aws.total);
  assert.ok(Math.abs(r.monthlySaving - (pricierTotal - cheaperTotal)) < 0.01);
  assert.ok(Math.abs(r.annualSaving - r.monthlySaving * 12) < 0.01);
  assert.equal(r.cheaper, r.azure.total < r.aws.total ? 'azure' : 'aws');
  assert.ok(r.levers.length >= 3);
  assert.match(r.disclaimer, /[Ee]stimates/);
});

test('cost: named services appear and cost scales with nodes/egress', () => {
  const base = cloudCost({});
  const azureItems = base.azure.lineItems.map((i) => i.item).join(' ');
  const awsItems = base.aws.lineItems.map((i) => i.item).join(' ');
  assert.match(azureItems, /AKS/); assert.match(azureItems, /API Management/);
  assert.match(azureItems, /Log Analytics/);
  assert.match(awsItems, /EKS/); assert.match(awsItems, /Load Balancer/);
  assert.match(awsItems, /CloudWatch/);
  const bigger = cloudCost({ nodes: 10, egressGb: 5000 });
  assert.ok(bigger.azure.total > base.azure.total);
  assert.ok(bigger.aws.total > base.aws.total);
  assert.ok(platform.PRICES.azure.egressPerGb > 0);
});

/* ---------------- incident commander ---------------- */

test('incident: alert storm dedupes by fingerprint and groups by name', () => {
  const r = incidentCommander({ rootCause: 'db-connection-pool' });
  assert.ok(r.alerts.length >= 25);
  assert.ok(r.dedupedCount > 0);
  const unique = new Set(r.alerts.map((a) => a.fingerprint));
  assert.equal(unique.size, r.alerts.length - r.dedupedCount);
  assert.equal(
    r.groups.reduce((a, g) => a + g.count, 0), r.alerts.length);
  for (const g of r.groups) assert.ok(g.services.length >= 1);
  const times = r.alerts.map((a) => a.startsAtMin);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test('incident: true root cause ranks first for every scenario', () => {
  for (const cause of ['db-connection-pool', 'bad-deploy', 'cert-expiry',
    'node-pressure', 'dependency-outage']) {
    const r = incidentCommander({ rootCause: cause });
    assert.equal(r.rootCauses[0].cause, cause);
    assert.ok(r.rootCauses[0].confidence > 0.8);
    assert.ok(r.rootCauses[0].evidence.length >= 3);
    assert.equal(r.rootCauses.length, 5);
    const confs = r.rootCauses.map((c) => c.confidence);
    assert.deepEqual(confs, [...confs].sort((a, b) => b - a));
  }
});

test('incident: postmortem, timeline and escalation are complete', () => {
  const r = incidentCommander({ rootCause: 'bad-deploy' });
  for (const section of ['## Summary', '## Impact', '## Timeline',
    '## Root cause', '## Action items']) {
    assert.ok(r.postmortemMd.includes(section), section);
  }
  assert.ok(r.timeline.length >= 5);
  assert.ok(r.escalation.length >= 3);
  const after = r.escalation.map((e) => e.afterMin);
  assert.deepEqual(after, [...after].sort((a, b) => a - b));
  assert.ok(r.escalation.every((e) => e.who && e.channel));
});

test('incident: deterministic; unknown root cause throws', () => {
  assert.deepEqual(
    incidentCommander({ rootCause: 'cert-expiry' }),
    incidentCommander({ rootCause: 'cert-expiry' }));
  assert.throws(() => incidentCommander({ rootCause: 'aliens' }), RangeError);
});
