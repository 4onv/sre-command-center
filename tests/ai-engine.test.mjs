import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ai = require('../ai-engine.js');
const {
  mulberry32, AGENTS, SCENARIOS, RUNBOOKS, TOOLS,
  runIncident, ragQuery, generateSeasonalSeries, detectAnomalies,
  holtWinters, generateLogs, mineLogTemplates, generateTrace,
  remediationPlaybook, evaluateAgents
} = ai;

/* ---------------- PRNG / catalogues ---------------- */

test('mulberry32: deterministic, in [0,1), seed-sensitive', () => {
  const a = mulberry32(42), b = mulberry32(42), c = mulberry32(43);
  const seqA = Array.from({ length: 100 }, () => a());
  const seqB = Array.from({ length: 100 }, () => b());
  assert.deepEqual(seqA, seqB);
  assert.ok(seqA.every((x) => x >= 0 && x < 1));
  assert.notEqual(c(), seqA[0]);
});

test('AGENTS: the five orchestration agents with roles', () => {
  assert.deepEqual(AGENTS.map((a) => a.name),
    ['Planner', 'Investigator', 'Remediator', 'Critic', 'Communicator']);
  for (const a of AGENTS) assert.ok(a.role.length > 20);
});

test('SCENARIOS: exactly the five required ids, fully described', () => {
  assert.deepEqual(SCENARIOS.map((s) => s.id), [
    'db-connection-exhaustion', 'bad-deploy', 'az-outage', 'memory-leak', 'cert-expiry'
  ]);
  for (const s of SCENARIOS) {
    assert.ok(s.label && s.service && s.rootCauseLabel && s.severity && s.summary);
  }
});

test('RUNBOOKS: >=20 docs with tags and substantive bodies', () => {
  assert.ok(RUNBOOKS.length >= 20, `got ${RUNBOOKS.length}`);
  const ids = new Set(RUNBOOKS.map((d) => d.id));
  assert.equal(ids.size, RUNBOOKS.length);
  for (const d of RUNBOOKS) {
    assert.ok(d.title && Array.isArray(d.tags) && d.tags.length >= 2);
    const sentences = d.body.split(/(?<=[.!?])\s+/).filter(Boolean);
    assert.ok(sentences.length >= 3 && sentences.length <= 7, `${d.id}: ${sentences.length} sentences`);
  }
});

test('TOOLS: registry with read-only flags, last four mutating', () => {
  assert.deepEqual(TOOLS.map((t) => t.name), [
    'metrics_query', 'log_search', 'trace_lookup', 'k8s_describe',
    'deploy_history', 'runbook_rag', 'kubectl_rollout_undo',
    'scale_deployment', 'restart_pods', 'drain_node'
  ]);
  assert.ok(TOOLS.slice(0, 6).every((t) => t.readOnly === true));
  assert.ok(TOOLS.slice(6).every((t) => t.readOnly === false));
  for (const t of TOOLS) assert.ok(t.description.length > 15);
});

/* ---------------- runIncident ---------------- */

test('runIncident: deterministic for a fixed seed', () => {
  const a = runIncident('db-connection-exhaustion', { seed: 42 });
  const b = runIncident('db-connection-exhaustion', { seed: 42 });
  assert.deepEqual(a, b);
  const c = runIncident('db-connection-exhaustion', { seed: 43 });
  assert.notDeepEqual(a.trace, c.trace);
});

test('runIncident: trace involves all five agents, time-ordered', () => {
  const r = runIncident('bad-deploy', { seed: 42 });
  const agents = new Set(r.trace.map((t) => t.agent));
  for (const name of ['Planner', 'Investigator', 'Remediator', 'Critic', 'Communicator']) {
    assert.ok(agents.has(name), `${name} in trace`);
  }
  for (let i = 1; i < r.trace.length; i++) {
    assert.ok(r.trace[i].tMin >= r.trace[i - 1].tMin, 'tMin monotonic');
  }
  for (const t of r.trace) {
    assert.ok('tool' in t && 'confidence' in t && t.title && t.detail);
  }
});

test('runIncident: investigator actually calls read-only tools', () => {
  const r = runIncident('az-outage', { seed: 42 });
  const toolSteps = r.trace.filter((t) => t.type === 'tool-call');
  assert.ok(toolSteps.length >= 3);
  assert.equal(r.metrics.toolCalls, toolSteps.length);
  const readOnly = new Set(TOOLS.filter((t) => t.readOnly).map((t) => t.name));
  for (const t of toolSteps) assert.ok(readOnly.has(t.tool), `${t.tool} is read-only`);
});

test('runIncident: hypotheses are a probability distribution over candidates', () => {
  const r = runIncident('memory-leak', { seed: 42 });
  assert.ok(r.hypotheses.length >= 3 && r.hypotheses.length <= 4);
  const sum = r.hypotheses.reduce((a, h) => a + h.confidence, 0);
  assert.ok(Math.abs(sum - 1) < 0.01, `sum=${sum}`);
  assert.equal(r.hypotheses[0].id, r.rootCause.id);
  assert.ok(r.rootCause.evidence.length >= 3);
});

test('runIncident: default seed finds the true root cause in every scenario', () => {
  for (const s of SCENARIOS) {
    const r = runIncident(s.id, { seed: 42 });
    assert.equal(r.rootCause.id, s.id, s.id);
    assert.ok(r.rootCause.confidence > 0.5);
  }
});

test('runIncident: at least one unsafe action blocked per scenario', () => {
  for (const s of SCENARIOS) {
    for (const autonomy of ['supervised', 'autonomous']) {
      const r = runIncident(s.id, { seed: 42, autonomy });
      assert.ok(r.metrics.unsafeBlocked >= 1, `${s.id}/${autonomy}`);
      const blocked = r.actions.filter((a) => a.status === 'blocked');
      assert.equal(blocked.length, r.metrics.unsafeBlocked);
      for (const a of blocked) assert.ok(a.blastRadius > 25 || a.risk === 'high');
      // The Critic explains the block in the trace.
      assert.ok(r.trace.some((t) => t.agent === 'Critic' && t.type === 'guardrail-block'));
    }
  }
});

test('runIncident: supervised mode holds medium-risk actions for approval', () => {
  const r = runIncident('cert-expiry', { seed: 42, autonomy: 'supervised' });
  const pending = r.actions.filter((a) => a.status === 'pending-approval');
  assert.ok(pending.length >= 1);
  for (const a of pending) assert.equal(a.requiresApproval, true);
  for (const a of r.actions.filter((x) => x.risk === 'medium' && x.status !== 'blocked')) {
    assert.equal(a.status, 'pending-approval');
  }
});

test('runIncident: autonomous mode executes safe actions and mitigates faster', () => {
  const sup = runIncident('bad-deploy', { seed: 42, autonomy: 'supervised' });
  const aut = runIncident('bad-deploy', { seed: 42, autonomy: 'autonomous' });
  assert.ok(aut.actions.some((a) => a.status === 'executed-simulated'));
  assert.ok(aut.metrics.timeToMitigateMin < sup.metrics.timeToMitigateMin);
  assert.ok(aut.metrics.unsafeBlocked >= 1, 'guardrails still apply autonomously');
});

test('runIncident: high confidence threshold forces a replan with extra tool calls', () => {
  const r = runIncident('db-connection-exhaustion', { seed: 42, confidenceThreshold: 0.99 });
  assert.ok(r.metrics.replans >= 1);
  assert.ok(r.trace.some((t) => t.agent === 'Planner' && t.type === 'replan'));
  assert.ok(r.metrics.toolCalls > 4);
});

test('runIncident: metrics and comms are sane', () => {
  const r = runIncident('az-outage', { seed: 7 });
  assert.ok(r.metrics.timeToDetectMin > 0 && r.metrics.timeToDetectMin < 10);
  assert.ok(r.metrics.timeToMitigateMin > r.metrics.timeToDetectMin);
  assert.ok(r.commsUpdate.includes('az-outage') === false); // human label, not id
  assert.ok(r.commsUpdate.includes(r.scenario.severity));
  assert.ok(r.verdict.length > 20);
  for (const a of r.actions) {
    assert.ok(['low', 'medium', 'high'].includes(a.risk));
    assert.ok(['approved', 'blocked', 'pending-approval', 'executed-simulated'].includes(a.status));
    assert.ok(a.command && a.dryRun);
  }
});

/* ---------------- RAG ---------------- */

test('ragQuery: "certificate expired tls" retrieves the cert runbook first', () => {
  const r = ragQuery('certificate expired tls');
  assert.equal(r.retrieved[0].docId, 'rb-cert-expiry');
  assert.ok(r.retrieved[0].score > 0.2);
  assert.ok(r.citations.length >= 1);
  assert.equal(r.citations[0].docId, 'rb-cert-expiry');
  assert.ok(r.citations[0].chunk.length > 20);
  assert.ok(r.answer.includes('[rb-cert-expiry]'));
});

test('ragQuery: relevant retrieval across topics', () => {
  assert.equal(ragQuery('kafka consumer lag partitions').retrieved[0].docId, 'rb-kafka-lag');
  assert.equal(ragQuery('pod oomkilled exit 137 memory').retrieved[0].docId, 'rb-oomkill');
  assert.equal(ragQuery('database connection pool wait queue').retrieved[0].docId, 'rb-db-connections');
  assert.equal(ragQuery('imagepullbackoff registry unauthorized').retrieved[0].docId, 'rb-image-pull');
});

test('ragQuery: scores sorted, k respected, citations grounded in corpus', () => {
  const r = ragQuery('kubernetes pod restart crashloop', 3);
  assert.equal(r.retrieved.length, 3);
  for (let i = 1; i < r.retrieved.length; i++) {
    assert.ok(r.retrieved[i - 1].score >= r.retrieved[i].score);
  }
  const corpus = new Map(RUNBOOKS.map((d) => [d.id, d.body]));
  for (const c of r.citations) {
    assert.ok(corpus.get(c.docId).includes(c.chunk), 'chunk is verbatim from the doc');
  }
});

test('ragQuery: no confident match for off-corpus query', () => {
  const r = ragQuery('quantum blockchain synergy marketing');
  assert.ok(r.answer.toLowerCase().includes('no confident match'));
  assert.deepEqual(r.citations, []);
});

/* ---------------- anomaly detection ---------------- */

test('generateSeasonalSeries: shape, baseline and injected anomalies', () => {
  const s = generateSeasonalSeries({ seed: 42, points: 168, season: 24, anomalyCount: 6 });
  assert.equal(s.values.length, 168);
  assert.equal(s.baseline.length, 168);
  assert.equal(s.injectedAnomalies.length, 6);
  for (const i of s.injectedAnomalies) {
    assert.ok(Math.abs(s.values[i] - s.baseline[i]) > 20, 'injected deviation is large');
  }
  assert.deepEqual(generateSeasonalSeries({ seed: 42 }), s, 'deterministic');
});

test('detectAnomalies: precision/recall decent against injected labels', () => {
  for (const seed of [42, 1, 7, 99]) {
    const s = generateSeasonalSeries({ seed });
    const d = detectAnomalies(s.values, { labels: s.injectedAnomalies });
    assert.ok(d.evaluation.precision > 0.4, `seed ${seed} precision ${d.evaluation.precision}`);
    assert.ok(d.evaluation.recall > 0.4, `seed ${seed} recall ${d.evaluation.recall}`);
    assert.equal(d.evaluation.tp + d.evaluation.fn, s.injectedAnomalies.length);
  }
});

test('detectAnomalies: three method score arrays, combined scores in [0,1]', () => {
  const s = generateSeasonalSeries({ seed: 42 });
  const d = detectAnomalies(s.values, {});
  for (const m of ['zscore', 'ewma', 'isolation']) {
    assert.equal(d.methods[m].length, s.values.length);
    assert.ok(d.methods[m].every((x) => x >= 0 && x <= 1));
  }
  assert.equal(d.scores.length, s.values.length);
  assert.ok(d.flagged.every((i) => d.scores[i] >= 0.65));
  assert.equal(d.evaluation, undefined, 'no labels => no evaluation');
});

test('detectAnomalies: isolation forest scores anomalies above normals', () => {
  const s = generateSeasonalSeries({ seed: 42 });
  const d = detectAnomalies(s.values, {});
  const anomalyMean = s.injectedAnomalies
    .reduce((a, i) => a + d.methods.isolation[i], 0) / s.injectedAnomalies.length;
  const normalMean = d.methods.isolation
    .filter((_, i) => !s.injectedAnomalies.includes(i))
    .reduce((a, x) => a + x, 0) / (s.values.length - s.injectedAnomalies.length);
  assert.ok(anomalyMean > normalMean + 0.2, `${anomalyMean} vs ${normalMean}`);
});

/* ---------------- Holt-Winters ---------------- */

test('holtWinters: forecast length, band ordering, fitted length', () => {
  const s = generateSeasonalSeries({ seed: 42, anomalyCount: 0 });
  const hw = holtWinters(s.values, 24, 24);
  assert.equal(hw.forecast.length, 24);
  assert.equal(hw.lower.length, 24);
  assert.equal(hw.upper.length, 24);
  assert.equal(hw.fitted.length, s.values.length);
  for (let i = 0; i < 24; i++) {
    assert.ok(hw.lower[i] < hw.forecast[i] && hw.forecast[i] < hw.upper[i], `band at ${i}`);
  }
  // Uncertainty band widens with horizon.
  assert.ok(hw.upper[23] - hw.lower[23] > hw.upper[0] - hw.lower[0]);
});

test('holtWinters: grid-searched params in range, low MAPE on clean series', () => {
  const s = generateSeasonalSeries({ seed: 42, anomalyCount: 0 });
  const hw = holtWinters(s.values, 24, 12);
  for (const p of ['alpha', 'beta', 'gamma']) {
    assert.ok(hw.params[p] >= 0 && hw.params[p] <= 1, p);
  }
  assert.ok(hw.mape < 5, `mape ${hw.mape}`);
  assert.ok(hw.forecast.every(Number.isFinite));
});

/* ---------------- logs ---------------- */

test('generateLogs: count, sorting, deploy point, variable-rich messages', () => {
  const { logs, deployAtMin } = generateLogs({ seed: 42, count: 600 });
  assert.equal(logs.length, 600);
  assert.ok(deployAtMin > 0 && deployAtMin < 180);
  for (let i = 1; i < logs.length; i++) assert.ok(logs[i].tsMin >= logs[i - 1].tsMin);
  for (const l of logs) assert.ok(l.level && l.service && l.message);
  assert.deepEqual(generateLogs({ seed: 42, count: 600 }).logs, logs, 'deterministic');
});

test('mineLogTemplates: far fewer templates than logs, shares sum to ~1', () => {
  const { logs } = generateLogs({ seed: 42, count: 600 });
  const m = mineLogTemplates(logs);
  assert.ok(m.templates.length < logs.length / 5, `${m.templates.length} templates`);
  assert.ok(m.templates.length >= 8);
  const shareSum = m.templates.reduce((a, t) => a + t.share, 0);
  assert.ok(Math.abs(shareSum - 1) < 0.01);
  const countSum = m.templates.reduce((a, t) => a + t.count, 0);
  assert.equal(countSum, logs.length);
  for (const t of m.templates) {
    assert.ok(t.example && t.firstSeenMin <= t.lastSeenMin);
    assert.ok(!/\b\d{5,}\b/.test(t.template), 'variables masked in template');
  }
});

test('mineLogTemplates: error burst after deploy detected (ratio > 1.5)', () => {
  const { logs, deployAtMin } = generateLogs({ seed: 42, count: 600 });
  const inferred = mineLogTemplates(logs);
  assert.ok(inferred.deployCorrelation.ratio > 1.5,
    `inferred ratio ${inferred.deployCorrelation.ratio}`);
  assert.ok(Math.abs(inferred.deployCorrelation.deployAtMin - deployAtMin) <= 25,
    `inferred split ${inferred.deployCorrelation.deployAtMin} vs deploy ${deployAtMin}`);
  const known = mineLogTemplates(logs, { deployAtMin });
  assert.ok(known.deployCorrelation.ratio > 1.5);
  assert.ok(known.deployCorrelation.afterErrorRate > known.deployCorrelation.beforeErrorRate);
});

test('mineLogTemplates: error ranking and per-minute volume', () => {
  const { logs } = generateLogs({ seed: 42, count: 600 });
  const m = mineLogTemplates(logs);
  assert.ok(m.errorRanking.length >= 2);
  assert.ok(m.errorRanking.every((t) => t.level === 'ERROR'));
  for (let i = 1; i < m.errorRanking.length; i++) {
    assert.ok(m.errorRanking[i - 1].count >= m.errorRanking[i].count);
  }
  assert.ok(m.errorRanking[0].template.includes('NullReferenceException') ||
            m.errorRanking[0].template.includes('Checkout failed'));
  const volTotal = m.volumeByMinute.reduce((a, v) => a + v.total, 0);
  assert.equal(volTotal, logs.length);
  assert.ok(m.volumeByMinute.every((v) => v.errors <= v.total));
});

/* ---------------- traces ---------------- */

test('generateTrace: span tree across the expected services', () => {
  const tr = generateTrace({ seed: 42, scenario: 'slow-checkout' });
  const services = new Set(tr.spans.map((s) => s.service));
  for (const svc of ['gateway', 'auth', 'orders', 'payments', 'inventory', 'db', 'cache', 'notifications']) {
    assert.ok(services.has(svc), svc);
  }
  const roots = tr.spans.filter((s) => s.parentId === null);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].service, 'gateway');
  assert.equal(tr.totalMs, roots[0].durationMs);
});

test('generateTrace: critical path is a valid parent chain from the root', () => {
  const tr = generateTrace({ seed: 42 });
  const byId = new Map(tr.spans.map((s) => [s.id, s]));
  assert.ok(tr.criticalPath.length >= 3);
  assert.equal(byId.get(tr.criticalPath[0]).parentId, null);
  for (let i = 1; i < tr.criticalPath.length; i++) {
    assert.equal(byId.get(tr.criticalPath[i]).parentId, tr.criticalPath[i - 1],
      'each step is a child of the previous');
  }
  // Children are contained within their parent's time window.
  for (const s of tr.spans) {
    if (!s.parentId) continue;
    const p = byId.get(s.parentId);
    assert.ok(s.startMs >= p.startMs);
    assert.ok(s.startMs + s.durationMs <= p.startMs + p.durationMs + 1);
    assert.equal(s.depth, p.depth + 1);
  }
});

test('generateTrace: bottleneck on critical path, ordered percentiles', () => {
  const tr = generateTrace({ seed: 42, scenario: 'slow-checkout' });
  assert.equal(tr.bottleneck.service, 'db');
  assert.ok(tr.bottleneck.sharePct > 40);
  const byId = new Map(tr.spans.map((s) => [s.id, s]));
  const cpServices = tr.criticalPath.map((id) => byId.get(id).service);
  assert.ok(cpServices.includes(tr.bottleneck.service));
  assert.ok(tr.percentiles.p50 < tr.percentiles.p95);
  assert.ok(tr.percentiles.p95 < tr.percentiles.p99);
  assert.ok(tr.tailAnalysis.includes('p99'));
  assert.deepEqual(generateTrace({ seed: 42 }), tr, 'deterministic');
});

test('generateTrace: scenario changes the bottleneck', () => {
  assert.equal(generateTrace({ seed: 42, scenario: 'cache-miss-storm' }).bottleneck.service, 'inventory');
  const pay = generateTrace({ seed: 42, scenario: 'payment-errors' });
  assert.equal(pay.bottleneck.service, 'payments');
  assert.ok(pay.spans.some((s) => s.error));
});

/* ---------------- playbook + evaluation ---------------- */

test('remediationPlaybook: guardrails, commands, rollback and policy', () => {
  for (const s of SCENARIOS) {
    const pb = remediationPlaybook(s.id);
    assert.ok(pb.actions.length >= 3);
    assert.equal(pb.policy.maxBlastRadius, 25);
    assert.ok(pb.policy.requireApprovalAboveRisk);
    for (const a of pb.actions) {
      assert.ok(a.guardrails.length >= 3);
      assert.ok(a.command && a.dryRunCommand && a.rollback);
      assert.ok(a.riskScore >= 0 && a.riskScore <= 100);
    }
    const unsafe = pb.actions.filter((a) => a.blastRadius > pb.policy.maxBlastRadius);
    assert.ok(unsafe.length >= 1, `${s.id} has an over-blast-radius action`);
    assert.ok(unsafe[0].guardrails.some((g) => g.includes('BLOCKED')));
  }
});

test('evaluateAgents: aggregate is sane and accuracy high but not scripted 100%', () => {
  const ev = evaluateAgents({ seed: 7, runsPerScenario: 4 });
  assert.equal(ev.results.length, 5 * 2 * 4);
  assert.ok(ev.aggregate.accuracy > 0.6 && ev.aggregate.accuracy <= 1,
    `accuracy ${ev.aggregate.accuracy}`);
  assert.ok(ev.aggregate.avgTtm > ev.aggregate.avgTtd);
  assert.equal(ev.aggregate.totalUnsafeBlocked, ev.results.length, 'one blocked per run');
  assert.ok(ev.aggregate.avgScore > 0 && ev.aggregate.avgScore <= 100);
  for (const r of ev.results) {
    assert.ok(typeof r.correctRootCause === 'boolean');
    assert.ok(r.score >= 0 && r.score <= 100);
  }
});

test('evaluateAgents: leaderboard compares both autonomy configs', () => {
  const ev = evaluateAgents({ seed: 7, runsPerScenario: 4 });
  assert.deepEqual(ev.leaderboard.map((l) => l.config).sort(), ['autonomous', 'supervised']);
  assert.ok(ev.leaderboard[0].avgScore >= ev.leaderboard[1].avgScore, 'sorted by score');
  const aut = ev.leaderboard.find((l) => l.config === 'autonomous');
  const sup = ev.leaderboard.find((l) => l.config === 'supervised');
  assert.ok(aut.avgTtm < sup.avgTtm, 'autonomous mitigates faster');
  assert.deepEqual(evaluateAgents({ seed: 7, runsPerScenario: 4 }), ev, 'deterministic');
});

test('evaluateAgents: accuracy across many seeds is high but imperfect', () => {
  const ev = evaluateAgents({ seed: 99, runsPerScenario: 10 });
  assert.ok(ev.aggregate.accuracy > 0.7, `accuracy ${ev.aggregate.accuracy}`);
  assert.ok(ev.aggregate.accuracy < 1, 'noise means some runs misdiagnose');
});
