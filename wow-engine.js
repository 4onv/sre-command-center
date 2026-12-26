/*
 * AegisAI — wow-factor engine (part D).
 *
 * Pure, deterministic, dependency-free simulations for the SRE Command
 * Center: a digital twin with graph-diffusion fault cascade, a guarded
 * self-healing loop, predictive-vs-reactive autoscaling, an attack graph
 * with path/cut-set analysis, a carbon/cost region optimizer, and a
 * unified war-room replay.
 *
 * Honesty note: every number here is SIMULATED from the seeded models
 * below (carbon intensities and prices are labelled estimates). Nothing
 * is measured from a real cloud account. Same seed => same output, in
 * the browser and under `node --test`.
 */
(function (global) {
  'use strict';

  /* ---------------- shared helpers ---------------- */

  // mulberry32: tiny deterministic PRNG. Implemented locally so the
  // engine has zero dependencies and identical output everywhere.
  function mulberry32(seed) {
    var a = (Number(seed) || 0) >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function num(v, fb) { var n = Number(v); return Number.isFinite(n) ? n : (fb || 0); }
  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
  function round(n, p) { var f = Math.pow(10, p || 0); return Math.round(n * f) / f; }
  function mean(xs) { return xs.length ? xs.reduce(function (a, b) { return a + b; }, 0) / xs.length : 0; }

  /* ================================================================== */
  /* 1. Digital twin — dependency graph + health diffusion              */
  /* ================================================================== */
  // Edge direction: caller -> callee ("orders calls payments"). Health
  // diffuses callee -> caller: if a dependency degrades, its callers
  // degrade in proportion to the edge weight, then THEIR callers, etc.
  var TWIN_SERVICES = [
    { id: 'edge',          label: 'Edge / APIM',   x: 8,  y: 50, tier: 'edge',     replicas: 4, baseRps: 2400, baseP99: 90,  baseCpu: 38 },
    { id: 'gateway',       label: 'API Gateway',   x: 26, y: 50, tier: 'edge',     replicas: 6, baseRps: 2200, baseP99: 120, baseCpu: 44 },
    { id: 'auth',          label: 'Auth',          x: 44, y: 18, tier: 'platform', replicas: 4, baseRps: 900,  baseP99: 80,  baseCpu: 35 },
    { id: 'orders',        label: 'Orders',        x: 46, y: 48, tier: 'core',     replicas: 8, baseRps: 1100, baseP99: 180, baseCpu: 52 },
    { id: 'payments',      label: 'Payments',      x: 66, y: 30, tier: 'core',     replicas: 6, baseRps: 650,  baseP99: 240, baseCpu: 48 },
    { id: 'inventory',     label: 'Inventory',     x: 66, y: 58, tier: 'core',     replicas: 5, baseRps: 800,  baseP99: 150, baseCpu: 41 },
    { id: 'notifications', label: 'Notifications', x: 66, y: 84, tier: 'async',    replicas: 3, baseRps: 420,  baseP99: 200, baseCpu: 30 },
    { id: 'worker',        label: 'Worker',        x: 46, y: 84, tier: 'async',    replicas: 4, baseRps: 380,  baseP99: 320, baseCpu: 55 },
    { id: 'db',            label: 'Database',      x: 88, y: 42, tier: 'data',     replicas: 3, baseRps: 1500, baseP99: 45,  baseCpu: 47 },
    { id: 'cache',         label: 'Cache',         x: 88, y: 72, tier: 'data',     replicas: 3, baseRps: 1800, baseP99: 12,  baseCpu: 28 }
  ];
  // weight = share of the caller's health explained by this dependency.
  var TWIN_EDGES = [
    { from: 'edge', to: 'gateway', rps: 2200, weight: 0.85 },
    { from: 'gateway', to: 'auth', rps: 900, weight: 0.35 },
    { from: 'gateway', to: 'orders', rps: 1100, weight: 0.55 },
    { from: 'gateway', to: 'inventory', rps: 500, weight: 0.25 },
    { from: 'orders', to: 'payments', rps: 650, weight: 0.60 },
    { from: 'orders', to: 'inventory', rps: 700, weight: 0.35 },
    { from: 'orders', to: 'notifications', rps: 300, weight: 0.12 },
    { from: 'orders', to: 'db', rps: 900, weight: 0.45 },
    { from: 'payments', to: 'auth', rps: 400, weight: 0.25 },
    { from: 'payments', to: 'db', rps: 650, weight: 0.55 },
    { from: 'inventory', to: 'db', rps: 600, weight: 0.50 },
    { from: 'inventory', to: 'cache', rps: 1100, weight: 0.30 },
    { from: 'auth', to: 'cache', rps: 700, weight: 0.25 },
    { from: 'auth', to: 'db', rps: 350, weight: 0.40 },
    { from: 'worker', to: 'inventory', rps: 250, weight: 0.30 },
    { from: 'worker', to: 'notifications', rps: 380, weight: 0.40 },
    { from: 'notifications', to: 'cache', rps: 200, weight: 0.15 }
  ];

  function digitalTwin(input) {
    input = input || {};
    var seed = input.seed == null ? 3 : input.seed;
    var ticks = Math.max(10, Math.round(num(input.ticks, 60)));
    var faultAt = clamp(Math.round(num(input.faultAt, 25)), 1, ticks - 5);
    var faultService = TWIN_SERVICES.some(function (s) { return s.id === input.faultService; })
      ? input.faultService : 'payments';
    var mitigationAt = Math.min(ticks - 6, faultAt + Math.max(8, Math.round(ticks * 0.3)));
    var rng = mulberry32(seed);

    var deps = {}; // id -> [{to, weight}]
    TWIN_SERVICES.forEach(function (s) { deps[s.id] = []; });
    TWIN_EDGES.forEach(function (e) { deps[e.from].push(e); });

    var health = {};
    TWIN_SERVICES.forEach(function (s) { health[s.id] = 0.995; });
    var minHealth = {}; TWIN_SERVICES.forEach(function (s) { minHealth[s.id] = 1; });

    var frames = [], peakErrorRate = 0, peakServiceErrorRate = 0, recoveredAt = null;

    for (var t = 0; t < ticks; t++) {
      var faultActive = t >= faultAt && t < mitigationAt;
      // One diffusion step: each service's target health is dragged down
      // by the ill-health of its dependencies (weighted, capped), and
      // health relaxes toward the target — so the cascade takes several
      // ticks to walk upstream and several more to heal after mitigation.
      var next = {};
      TWIN_SERVICES.forEach(function (s) {
        var drag = 0;
        deps[s.id].forEach(function (e) { drag += (1 - health[e.to]) * e.weight; });
        var target = 1 - clamp(drag, 0, 0.92);
        if (faultActive && s.id === faultService) target = Math.min(target, 0.12);
        // Circuit-breaker effect: after mitigation the faulted service is
        // restarted/rolled back and recovers faster than it fell.
        var rate = (!faultActive && t >= mitigationAt && s.id === faultService) ? 0.55 : 0.42;
        next[s.id] = clamp(health[s.id] + (target - health[s.id]) * rate, 0.02, 1);
      });
      health = next;

      var services = {}, errSum = 0, rpsSum = 0;
      TWIN_SERVICES.forEach(function (s) {
        var h = health[s.id];
        minHealth[s.id] = Math.min(minHealth[s.id], h);
        var noise = (rng() - 0.5) * 0.004;
        var errorRate = clamp((1 - h) * 0.85 + 0.001 + noise, 0, 0.95);
        var wave = 1 + 0.08 * Math.sin(t / 9 + s.x / 20);
        var rps = Math.round(s.baseRps * wave * (0.45 + 0.55 * h));
        services[s.id] = {
          health: round(h, 4),
          errorRate: round(errorRate, 4),
          p99Ms: Math.round(s.baseP99 * (1 + (1 - h) * 9) * (0.95 + rng() * 0.1)),
          cpu: round(clamp(s.baseCpu * (0.7 + 0.6 * (1 - h)) + (rng() - 0.5) * 4, 3, 99), 1),
          rps: rps
        };
        errSum += errorRate * rps; rpsSum += rps;
        peakServiceErrorRate = Math.max(peakServiceErrorRate, errorRate);
      });
      var overallErr = rpsSum ? errSum / rpsSum : 0;
      peakErrorRate = Math.max(peakErrorRate, overallErr);
      var avgHealth = mean(TWIN_SERVICES.map(function (s) { return health[s.id]; }));
      if (recoveredAt === null && t > mitigationAt && health[faultService] > 0.9 && avgHealth > 0.93) {
        recoveredAt = t;
      }
      frames.push({
        t: t,
        services: services,
        faultActive: faultActive,
        overallErrorRate: round(overallErr, 4),
        avgHealth: round(avgHealth, 4),
        // Hint for a particle-flow renderer: how many request particles
        // to draw, how fast, and what fraction should render as errors.
        particlesHint: {
          count: Math.round(clamp(rpsSum / 90, 12, 160)),
          speed: round(clamp(avgHealth, 0.15, 1), 3),
          errorFraction: round(clamp(overallErr, 0, 1), 4)
        }
      });
    }

    var blastRadius = TWIN_SERVICES
      .filter(function (s) { return minHealth[s.id] < 0.85; })
      .map(function (s) { return s.id; });

    return {
      simulated: true, seed: seed, ticks: ticks,
      faultAt: faultAt, faultService: faultService, mitigationAt: mitigationAt,
      nodes: TWIN_SERVICES.map(function (s) {
        return { id: s.id, label: s.label, x: s.x, y: s.y, tier: s.tier, replicas: s.replicas };
      }),
      edges: TWIN_EDGES.map(function (e) { return { from: e.from, to: e.to, rps: e.rps, weight: e.weight }; }),
      frames: frames,
      summary: {
        peakErrorRate: round(peakErrorRate, 4),
        peakServiceErrorRate: round(peakServiceErrorRate, 4),
        blastRadius: blastRadius,
        blastRadiusCount: blastRadius.length,
        recoveredAt: recoveredAt,
        mitigationAt: mitigationAt,
        minHealthByService: Object.keys(minHealth).reduce(function (acc, k) {
          acc[k] = round(minHealth[k], 4); return acc;
        }, {})
      }
    };
  }

  /* ================================================================== */
  /* 2. Self-healing loop — detect -> diagnose -> remediate -> verify   */
  /* ================================================================== */
  var HEALING_SCENARIOS = {
    'db-connection-exhaustion': {
      title: 'Database connection exhaustion', service: 'orders',
      signal: 'db_pool_wait_queue', signalBefore: 184, signalAfter: 3,
      diagnosis: 'Connection pool saturated: idle-in-transaction sessions from the new orders build hold 92% of the 200-connection pool; wait queue growing 40/min.',
      firstFix: 'Raise pool size 200 -> 320 and restart the two most saturated orders pods',
      firstFixWhyFail: 'Error rate fell only 38%: leaked sessions re-saturate the larger pool within 6 minutes.',
      secondFix: 'Roll back orders to previous build (leak-free), terminate idle-in-transaction sessions >60s, set pool statement_timeout=30s',
      blockedAction: 'Kill ALL database sessions including payments writer',
      blockedReason: 'Guardrail: blast-radius check — action would drop the payments writer and breach the payments SLO; requires human approval.',
      mttrMin: 23, sloBudgetSavedPct: 61
    },
    'bad-deploy': {
      title: 'Bad deploy — error budget burn', service: 'payments',
      signal: 'http_5xx_rate_pct', signalBefore: 18.4, signalAfter: 0.3,
      diagnosis: '5xx spike correlates exactly with payments v2.14.0 rollout (canary analysis skipped); null-reference in new tax-rounding path.',
      firstFix: 'Shift canary weight back to 5% and restart payments pods',
      firstFixWhyFail: '5xx persists at 9%: the bad build still serves the stable-weight traffic via a stale ingress rule.',
      secondFix: 'Full rollback to v2.13.2 via GitOps revert; purge stale ingress rule; re-run canary analysis gate',
      blockedAction: 'Force-delete the payments namespace and redeploy from scratch',
      blockedReason: 'Guardrail: destructive-action policy — namespace deletion is never autonomous; rollback path exists.',
      mttrMin: 17, sloBudgetSavedPct: 72
    },
    'memory-leak': {
      title: 'Memory leak — OOMKill loop', service: 'search',
      signal: 'container_memory_working_set_pct', signalBefore: 97, signalAfter: 54,
      diagnosis: 'Heap grows ~180MB/hour since cache-warmup change; GC pause p99 2.1s; 3 OOMKills in 20 minutes.',
      firstFix: 'Raise memory limit 2Gi -> 3Gi and rolling-restart search pods',
      firstFixWhyFail: 'Buys time but heap slope unchanged; projected OOMKill again in ~5 hours, verify gate fails on slope.',
      secondFix: 'Disable unbounded result cache via feature flag, roll back warmup change, add heap-slope alert',
      blockedAction: 'Disable OOMKill by removing memory limits entirely',
      blockedReason: 'Guardrail: resource-policy check — unbounded pods risk node-level eviction of co-located core services.',
      mttrMin: 31, sloBudgetSavedPct: 48
    },
    'az-outage': {
      title: 'Availability-zone outage', service: 'gateway',
      signal: 'healthy_endpoints_pct', signalBefore: 61, signalAfter: 99,
      diagnosis: 'AZ-2 node pool unreachable (cloud fabric event); 39% of gateway endpoints failing health checks.',
      firstFix: 'Cordon AZ-2 nodes and reschedule gateway pods to AZ-1/AZ-3',
      firstFixWhyFail: 'AZ-1 hits CPU saturation at 94% absorbing the load; p99 still 3.2x baseline.',
      secondFix: 'Scale gateway + orders replica counts 1.6x across surviving AZs, enable request shedding for non-critical routes',
      blockedAction: 'Fail over the primary database to the secondary region',
      blockedReason: 'Guardrail: data-plane policy — cross-region DB failover needs human approval while primary is still reachable.',
      mttrMin: 26, sloBudgetSavedPct: 55
    },
    'cert-expiry': {
      title: 'TLS certificate expiry', service: 'edge',
      signal: 'tls_handshake_failures_per_min', signalBefore: 1240, signalAfter: 2,
      diagnosis: 'Edge wildcard certificate expired 14 minutes ago; ACME renewal failed silently on a DNS-01 challenge after a zone migration.',
      firstFix: 'Trigger emergency ACME renewal for the edge wildcard certificate',
      firstFixWhyFail: 'Renewal still fails DNS-01: the _acme-challenge record points at the decommissioned zone.',
      secondFix: 'Switch issuer to HTTP-01, issue and deploy new certificate, fix DNS delegation, add 21/7/1-day expiry alerts',
      blockedAction: 'Serve traffic with TLS verification disabled / self-signed fallback',
      blockedReason: 'Guardrail: security policy — never downgrade transport security autonomously.',
      mttrMin: 19, sloBudgetSavedPct: 66
    }
  };

  function selfHealingLoop(scenarioId) {
    var id = HEALING_SCENARIOS[scenarioId] ? scenarioId : 'db-connection-exhaustion';
    var s = HEALING_SCENARIOS[id];
    var mid = round(s.signalBefore + (s.signalAfter - s.signalBefore) * 0.38, 2);
    var events = [
      { tMin: 0, phase: 'detect', actor: 'monitor',
        title: 'Anomaly detected on ' + s.service,
        detail: 'Multi-window burn-rate alert fired (14.4x over 1h/5m). ' + s.signal + ' breached its SLO threshold.',
        metric: { name: s.signal, before: round(s.signalAfter * 4, 2), after: s.signalBefore } },
      { tMin: 1, phase: 'detect', actor: 'agent',
        title: 'Incident opened, context gathered',
        detail: 'Agent pulled recent deploys, config changes, saturation metrics and correlated alerts for ' + s.service + '; blast radius estimated before any action.',
        metric: { name: 'correlated_alerts', before: 0, after: 7 } },
      { tMin: 3, phase: 'diagnose', actor: 'agent',
        title: 'Root-cause hypothesis formed',
        detail: s.diagnosis,
        metric: { name: 'diagnosis_confidence_pct', before: 41, after: 88 } },
      { tMin: 5, phase: 'remediate', actor: 'agent',
        title: 'Guardrail check: proposed aggressive action blocked',
        detail: 'Proposed: "' + s.blockedAction + '". ' + s.blockedReason,
        metric: { name: 'actions_blocked', before: 0, after: 1 } },
      { tMin: 6, phase: 'remediate', actor: 'agent',
        title: 'Remediation attempt 1 executed',
        detail: s.firstFix + '. Approved by policy: reversible, scoped to ' + s.service + ', within change budget.',
        metric: { name: s.signal, before: s.signalBefore, after: mid } },
      { tMin: 12, phase: 'verify', actor: 'monitor',
        title: 'Verification FAILED — replanning',
        detail: s.firstFixWhyFail + ' SLO burn still above threshold; loop returns to diagnose instead of declaring success.',
        metric: { name: 'error_budget_burn_rate', before: 14.4, after: 6.1 } },
      { tMin: 14, phase: 'diagnose', actor: 'agent',
        title: 'Re-diagnosis with new evidence',
        detail: 'Attempt-1 telemetry ruled out the shallow cause; agent revised the hypothesis and selected the deeper fix with a fresh blast-radius estimate.',
        metric: { name: 'diagnosis_confidence_pct', before: 88, after: 96 } },
      { tMin: 16, phase: 'remediate', actor: 'agent',
        title: 'Remediation attempt 2 executed',
        detail: s.secondFix + '.',
        metric: { name: s.signal, before: mid, after: s.signalAfter } },
      { tMin: 20, phase: 'verify', actor: 'monitor',
        title: 'Verification passed',
        detail: 'Error rate, p99 latency and saturation back inside SLO for 3 consecutive windows; synthetic checks green from 3 regions.',
        metric: { name: 'error_budget_burn_rate', before: 6.1, after: 0.4 } },
      { tMin: s.mttrMin, phase: 'verify', actor: 'system',
        title: 'Incident closed, postmortem drafted',
        detail: 'Loop closed autonomously inside guardrails. Timeline, blocked action and both attempts attached to the postmortem for human review.',
        metric: { name: 'service_health_pct', before: 62, after: 99.2 } }
    ];
    var guardrails = [
      { name: 'Blast-radius limit', status: 'pass', detail: 'Actions scoped to ' + s.service + '; estimated user impact < 5% per step.' },
      { name: 'Destructive-action block', status: 'blocked', detail: s.blockedReason },
      { name: 'Reversibility', status: 'pass', detail: 'Every executed action has a tested rollback path.' },
      { name: 'Change budget', status: 'pass', detail: '2 of 5 autonomous changes for this service used in the rolling hour.' },
      { name: 'Verify-before-close', status: 'pass', detail: 'Closure required 3 green SLO windows; first verify failure forced a replan.' }
    ];
    return {
      simulated: true, scenarioId: id, title: s.title, service: s.service,
      phases: ['detect', 'diagnose', 'remediate', 'verify'],
      events: events,
      guardrails: guardrails,
      result: {
        mttrMin: s.mttrMin,
        sloBudgetSavedPct: s.sloBudgetSavedPct,
        actionsExecuted: 2,
        actionsBlocked: 1,
        verifyFailures: 1,
        finalHealth: 0.992
      }
    };
  }

  /* ================================================================== */
  /* 3. Predictive vs reactive autoscaling                              */
  /* ================================================================== */
  function predictiveAutoscaling(input) {
    input = input || {};
    var seed = input.seed == null ? 5 : input.seed;
    var minutes = Math.max(30, Math.round(num(input.minutes, 180)));
    var rng = mulberry32(seed);
    var CAP_PER_REPLICA = 100;      // rps a replica serves at 100% CPU
    var TARGET_UTIL = 0.7;          // HPA target utilisation
    var COST_PER_REPLICA_MIN = 0.021; // simulated $

    // Traffic: diurnal wave + a sharp campaign spike + seeded noise.
    var spikeAt = Math.round(minutes * 0.58), spikeWidth = Math.max(4, minutes * 0.045);
    var traffic = [];
    for (var t = 0; t < minutes; t++) {
      var diurnal = 520 + 260 * Math.sin((t / minutes) * Math.PI * 1.6 - 0.6);
      var spike = 1500 * Math.exp(-Math.pow(t - spikeAt, 2) / (2 * spikeWidth * spikeWidth));
      var ramp = t > minutes * 0.8 ? (t - minutes * 0.8) * 2.2 : 0;
      traffic.push(Math.round(Math.max(120, diurnal + spike + ramp + (rng() - 0.5) * 46)));
    }
    function desiredFor(rps) {
      return clamp(Math.ceil(rps / (CAP_PER_REPLICA * TARGET_UTIL)), 3, 60);
    }
    // Forecast = smoothed FUTURE traffic (the model has seen this shape
    // before): mean of traffic over the next lead window, slightly
    // conservative. This is what lets predictive pre-scale.
    var LEAD = 12;
    var forecast = traffic.map(function (_, i) {
      var window = traffic.slice(i + 2, Math.min(minutes, i + 2 + LEAD));
      return window.length ? mean(window) * 1.04 : traffic[i];
    });

    function simulate(mode) {
      var replicas = desiredFor(traffic[0]);
      var series = [], pending = []; // {at, target} provisioning queue
      var lastScaleDown = -999, violations = 0, violationRps = 0;
      for (var i = 0; i < minutes; i++) {
        // Apply any provisioning that has landed (3-minute pod start).
        pending = pending.filter(function (p) {
          if (p.at <= i) { replicas = p.target; return false; } return true;
        });
        var signal, stabilization;
        if (mode === 'reactive') {
          // HPA sees metrics late (scrape + evaluation lag) and waits out
          // a long scale-down stabilization window.
          signal = traffic[Math.max(0, i - 5)];
          stabilization = 10;
        } else {
          signal = forecast[i];
          stabilization = 4;
        }
        var want = desiredFor(signal);
        var inFlight = pending.length ? pending[pending.length - 1].target : replicas;
        if (want > inFlight) {
          pending.push({ at: i + 3, target: want });          // scale up fast
        } else if (want < inFlight && i - lastScaleDown >= stabilization && !pending.length) {
          pending.push({ at: i + 2, target: Math.max(want, Math.ceil(inFlight * 0.7)) });
          lastScaleDown = i;
        }
        series.push(replicas);
        var capacity = replicas * CAP_PER_REPLICA;
        if (traffic[i] > capacity * 0.95) { violations++; violationRps += traffic[i] - capacity * 0.95; }
      }
      var replicaMinutes = series.reduce(function (a, b) { return a + b; }, 0);
      return {
        replicas: series,
        violations: violations,
        violationRpsMinutes: Math.round(violationRps),
        replicaMinutes: replicaMinutes,
        cost: round(replicaMinutes * COST_PER_REPLICA_MIN, 2),
        peakReplicas: Math.max.apply(null, series)
      };
    }

    var reactive = simulate('reactive');
    var predictive = simulate('predictive');
    return {
      simulated: true, seed: seed, minutes: minutes,
      capacityPerReplicaRps: CAP_PER_REPLICA, targetUtilisation: TARGET_UTIL,
      traffic: traffic,
      forecast: forecast.map(function (f) { return Math.round(f); }),
      reactive: reactive,
      predictive: predictive,
      savings: {
        violationReductionPct: reactive.violations
          ? round((reactive.violations - predictive.violations) / reactive.violations * 100, 1) : 0,
        costDeltaPct: reactive.cost
          ? round((predictive.cost - reactive.cost) / reactive.cost * 100, 1) : 0,
        replicaMinutesDelta: predictive.replicaMinutes - reactive.replicaMinutes
      },
      chartMax: Math.ceil(Math.max.apply(null, traffic.concat(
        reactive.replicas.map(function (r) { return r * CAP_PER_REPLICA; }),
        predictive.replicas.map(function (r) { return r * CAP_PER_REPLICA; })
      )) / 100) * 100
    };
  }

  /* ================================================================== */
  /* 4. Attack graph — paths to the crown jewel, blast radius, cut set  */
  /* ================================================================== */
  var ATTACK_NODES = [
    { id: 'internet',           label: 'Internet',            type: 'internet', x: 4,  y: 50 },
    { id: 'waf',                label: 'WAF / Front Door',    type: 'control',  x: 18, y: 38 },
    { id: 'apim',               label: 'API Management',      type: 'service',  x: 32, y: 38 },
    { id: 'web',                label: 'Web frontend',        type: 'service',  x: 46, y: 22 },
    { id: 'api',                label: 'Orders API',          type: 'service',  x: 48, y: 48 },
    { id: 'auth',               label: 'Auth / IdP',          type: 'identity', x: 46, y: 74 },
    { id: 'ci-runner',          label: 'CI runner',           type: 'service',  x: 18, y: 82 },
    { id: 'container-registry', label: 'Container registry',  type: 'service',  x: 34, y: 90 },
    { id: 'k8s-api',            label: 'Kubernetes API',      type: 'control',  x: 62, y: 86 },
    { id: 'service-account',    label: 'Service account',     type: 'identity', x: 66, y: 62 },
    { id: 'secrets-store',      label: 'Secrets store',       type: 'data',     x: 80, y: 78 },
    { id: 'orders-db',          label: 'Orders DB',           type: 'data', crownJewel: true, x: 92, y: 48 },
    { id: 'backup-bucket',      label: 'Backup bucket',       type: 'data',     x: 80, y: 18 },
    { id: 'admin-laptop',       label: 'Admin laptop',        type: 'identity', x: 18, y: 12 }
  ];
  // exploitability = simulated probability an attacker traverses the edge
  // given they hold the source node. No real CVE ids are claimed.
  var ATTACK_EDGES = [
    { from: 'internet', to: 'waf', via: 'WAF rule bypass / origin discovery', severity: 'medium', exploitability: 0.30 },
    { from: 'internet', to: 'admin-laptop', via: 'Phishing / credential theft', severity: 'high', exploitability: 0.45 },
    { from: 'internet', to: 'ci-runner', via: 'Poisoned pull request on self-hosted runner', severity: 'high', exploitability: 0.22 },
    { from: 'waf', to: 'apim', via: 'Rate-limit / auth-policy gap', severity: 'medium', exploitability: 0.35 },
    { from: 'apim', to: 'web', via: 'XSS / session riding', severity: 'medium', exploitability: 0.40 },
    { from: 'apim', to: 'api', via: 'Broken object-level authorization (BOLA)', severity: 'high', exploitability: 0.55 },
    { from: 'web', to: 'api', via: 'Stolen user session token', severity: 'medium', exploitability: 0.50 },
    { from: 'web', to: 'auth', via: 'Credential stuffing against login', severity: 'medium', exploitability: 0.35 },
    { from: 'api', to: 'auth', via: 'JWT validation flaw (alg confusion)', severity: 'high', exploitability: 0.30 },
    { from: 'api', to: 'service-account', via: 'SSRF to cloud metadata endpoint', severity: 'critical', exploitability: 0.32 },
    { from: 'api', to: 'orders-db', via: 'SQL injection in reporting filter', severity: 'critical', exploitability: 0.18 },
    { from: 'auth', to: 'service-account', via: 'Over-privileged token exchange', severity: 'high', exploitability: 0.35 },
    { from: 'ci-runner', to: 'container-registry', via: 'Push poisoned image (no signing enforced)', severity: 'critical', exploitability: 0.42 },
    { from: 'container-registry', to: 'k8s-api', via: 'Malicious image deployed by GitOps sync', severity: 'critical', exploitability: 0.38 },
    { from: 'admin-laptop', to: 'k8s-api', via: 'Stolen kubeconfig / cloud session', severity: 'critical', exploitability: 0.30 },
    { from: 'admin-laptop', to: 'secrets-store', via: 'Cached vault token on disk', severity: 'high', exploitability: 0.25 },
    { from: 'k8s-api', to: 'service-account', via: 'Exec into pod, read mounted SA token', severity: 'high', exploitability: 0.55 },
    { from: 'service-account', to: 'secrets-store', via: 'Over-broad secrets read permission', severity: 'critical', exploitability: 0.65 },
    { from: 'service-account', to: 'orders-db', via: 'Direct DB access from pod network', severity: 'high', exploitability: 0.45 },
    { from: 'secrets-store', to: 'orders-db', via: 'Stolen production DB credentials', severity: 'critical', exploitability: 0.82 },
    { from: 'secrets-store', to: 'backup-bucket', via: 'Storage keys in secrets store', severity: 'high', exploitability: 0.55 },
    { from: 'backup-bucket', to: 'orders-db', via: 'Restore / read unencrypted DB snapshot', severity: 'critical', exploitability: 0.60 }
  ];
  var SEVERITY_WEIGHT = { low: 0.4, medium: 0.65, high: 0.85, critical: 1 };

  function attackGraph() {
    var adjacency = {};
    ATTACK_NODES.forEach(function (n) { adjacency[n.id] = []; });
    ATTACK_EDGES.forEach(function (e) { adjacency[e.from].push(e); });
    var crown = 'orders-db';

    // All simple paths internet -> crown jewel (DFS, capped for safety).
    var MAX_PATHS = 64, rawPaths = [];
    (function dfs(node, visited, trail) {
      if (rawPaths.length >= MAX_PATHS) return;
      if (node === crown) { rawPaths.push(trail.slice()); return; }
      adjacency[node].forEach(function (e) {
        if (visited[e.to]) return;
        visited[e.to] = true; trail.push(e);
        dfs(e.to, visited, trail);
        trail.pop(); visited[e.to] = false;
      });
    })('internet', { internet: true }, []);

    var paths = rawPaths.map(function (edges) {
      var nodes = ['internet'].concat(edges.map(function (e) { return e.to; }));
      // Risk: geometric mean of exploitability (per-hop ease) scaled by
      // average severity — short, easy, critical paths score highest.
      var logSum = edges.reduce(function (a, e) { return a + Math.log(e.exploitability); }, 0);
      var geoMean = Math.exp(logSum / edges.length);
      var sev = mean(edges.map(function (e) { return SEVERITY_WEIGHT[e.severity] || 0.5; }));
      var weakest = edges.reduce(function (a, e) {
        return e.exploitability > a.exploitability ? e : a;
      }, edges[0]); // weakest defence = easiest hop to traverse
      return {
        nodes: nodes,
        hops: edges.length,
        risk: round(100 * geoMean * sev, 1),
        successProbability: round(edges.reduce(function (a, e) { return a * e.exploitability; }, 1), 5),
        weakestLink: { from: weakest.from, to: weakest.to, via: weakest.via, exploitability: weakest.exploitability }
      };
    }).sort(function (a, b) { return b.risk - a.risk; });

    // Blast radius: everything reachable from a node (BFS over edges).
    function blastRadius(nodeId) {
      if (!adjacency[nodeId]) return [];
      var seen = {}, queue = [nodeId];
      seen[nodeId] = true;
      while (queue.length) {
        var cur = queue.shift();
        adjacency[cur].forEach(function (e) {
          if (!seen[e.to]) { seen[e.to] = true; queue.push(e.to); }
        });
      }
      delete seen[nodeId];
      return Object.keys(seen).sort();
    }
    var blastRadiusByNode = {};
    ATTACK_NODES.forEach(function (n) { blastRadiusByNode[n.id] = blastRadius(n.id); });

    // Greedy cut set: repeatedly remove the edge that appears in the
    // most remaining attack paths, until paths are gone or we have a
    // small, actionable set. Greedy set-cover style — near-minimum.
    var remaining = rawPaths.map(function (edges) {
      return edges.map(function (e) { return e.from + '>' + e.to; });
    });
    var edgeByKey = {};
    ATTACK_EDGES.forEach(function (e) { edgeByKey[e.from + '>' + e.to] = e; });
    var cutSet = [];
    while (remaining.length && cutSet.length < 5) {
      var counts = {};
      remaining.forEach(function (p) {
        p.forEach(function (k) { counts[k] = (counts[k] || 0) + 1; });
      });
      var bestKey = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; })[0];
      var edge = edgeByKey[bestKey];
      var before = remaining.length;
      remaining = remaining.filter(function (p) { return p.indexOf(bestKey) === -1; });
      cutSet.push({
        action: 'Harden ' + edge.from + ' -> ' + edge.to + ': remediate "' + edge.via +
          '" (least-privilege, network policy, or control enforcement)',
        edge: { from: edge.from, to: edge.to, via: edge.via },
        removesPaths: before - remaining.length,
        effort: edge.exploitability > 0.6 ? 'low' : edge.exploitability > 0.35 ? 'medium' : 'high'
      });
    }

    return {
      simulated: true, crownJewel: crown,
      nodes: ATTACK_NODES.map(function (n) {
        var copy = { id: n.id, label: n.label, type: n.type, x: n.x, y: n.y };
        if (n.crownJewel) copy.crownJewel = true;
        return copy;
      }),
      edges: ATTACK_EDGES.map(function (e) {
        return { from: e.from, to: e.to, via: e.via, cve: null, severity: e.severity, exploitability: e.exploitability };
      }),
      paths: paths,
      pathCount: paths.length,
      cutSet: cutSet,
      cutSetSummary: {
        pathsBefore: paths.length,
        pathsRemoved: paths.length - remaining.length,
        pathsRemaining: remaining.length
      },
      blastRadius: blastRadius,
      blastRadiusByNode: blastRadiusByNode
    };
  }

  /* ================================================================== */
  /* 5. Carbon + cost region optimizer (labelled estimates)             */
  /* ================================================================== */
  // Rough public-grid intensity / price shapes for illustration only.
  var REGION_BASE = [
    { cloud: 'azure', region: 'central-india',   label: 'Azure Central India',   ratePerHour: 1.86, pue: 1.42, carbonIntensityGPerKwh: 632, renewablePct: 24, latencyMsFromIndia: 18 },
    { cloud: 'azure', region: 'southeast-asia',  label: 'Azure Southeast Asia',  ratePerHour: 1.88, pue: 1.38, carbonIntensityGPerKwh: 408, renewablePct: 31, latencyMsFromIndia: 52 },
    { cloud: 'azure', region: 'westeurope',      label: 'Azure West Europe',     ratePerHour: 2.02, pue: 1.30, carbonIntensityGPerKwh: 268, renewablePct: 58, latencyMsFromIndia: 118 },
    { cloud: 'azure', region: 'northeurope',     label: 'Azure North Europe',    ratePerHour: 1.98, pue: 1.28, carbonIntensityGPerKwh: 296, renewablePct: 64, latencyMsFromIndia: 132 },
    { cloud: 'azure', region: 'eastus',          label: 'Azure East US',         ratePerHour: 1.60, pue: 1.34, carbonIntensityGPerKwh: 379, renewablePct: 42, latencyMsFromIndia: 196 },
    { cloud: 'aws',   region: 'ap-south-1',      label: 'AWS Mumbai',            ratePerHour: 1.79, pue: 1.40, carbonIntensityGPerKwh: 612, renewablePct: 27, latencyMsFromIndia: 22 },
    { cloud: 'aws',   region: 'ap-southeast-1',  label: 'AWS Singapore',         ratePerHour: 1.90, pue: 1.36, carbonIntensityGPerKwh: 402, renewablePct: 33, latencyMsFromIndia: 55 },
    { cloud: 'aws',   region: 'eu-west-1',       label: 'AWS Ireland',           ratePerHour: 1.96, pue: 1.29, carbonIntensityGPerKwh: 284, renewablePct: 69, latencyMsFromIndia: 128 },
    { cloud: 'aws',   region: 'eu-north-1',      label: 'AWS Stockholm',         ratePerHour: 1.88, pue: 1.22, carbonIntensityGPerKwh: 42,  renewablePct: 96, latencyMsFromIndia: 141 },
    { cloud: 'aws',   region: 'us-east-1',       label: 'AWS N. Virginia',       ratePerHour: 1.66, pue: 1.33, carbonIntensityGPerKwh: 368, renewablePct: 45, latencyMsFromIndia: 188 }
  ];

  function carbonCostOptimizer(input) {
    input = input || {};
    var requestsPerDay = Math.max(0, num(input.requestsPerDay, 2000000));
    var computeHours = Math.max(0, num(input.computeHours, 720));
    var storageGb = Math.max(0, num(input.storageGb, 500));
    // Simulated fleet draw: ~14 kW average IT load for the compute fleet,
    // storage + request handling add a smaller constant term.
    var itKwh = computeHours * 14 + storageGb * 0.9 + (requestsPerDay * 30) / 1e6 * 6;

    var regions = REGION_BASE.map(function (r) {
      var kwhMonthly = itKwh * r.pue;
      var costMonthly = computeHours * r.ratePerHour
        + storageGb * 0.021
        + (requestsPerDay * 30) / 1e6 * 0.42;
      return {
        cloud: r.cloud, region: r.region, label: r.label, estimate: true,
        costMonthly: round(costMonthly, 2),
        carbonIntensityGPerKwh: r.carbonIntensityGPerKwh,
        kwhMonthly: Math.round(kwhMonthly),
        co2KgMonthly: round(kwhMonthly * r.carbonIntensityGPerKwh / 1000, 1),
        latencyMsFromIndia: r.latencyMsFromIndia,
        renewablePct: r.renewablePct,
        pareto: false
      };
    });

    // Pareto frontier over (cost, CO2): a region is on the frontier if no
    // other region is both cheaper AND greener.
    regions.forEach(function (r) {
      r.pareto = !regions.some(function (o) {
        return o !== r && o.costMonthly <= r.costMonthly && o.co2KgMonthly <= r.co2KgMonthly
          && (o.costMonthly < r.costMonthly || o.co2KgMonthly < r.co2KgMonthly);
      });
    });
    var pareto = regions.filter(function (r) { return r.pareto; })
      .sort(function (a, b) { return a.costMonthly - b.costMonthly; })
      .map(function (r) { return r.region; });

    function norm(v, key) {
      var vals = regions.map(function (r) { return r[key]; });
      var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
      return hi === lo ? 0 : (v - lo) / (hi - lo);
    }
    // Balanced = weighted normalised score across cost, carbon, latency.
    regions.forEach(function (r) {
      // Latency past ~80ms hurts interactive workloads disproportionately,
      // so it carries an extra penalty beyond the linear term.
      var latencyPenalty = Math.max(0, r.latencyMsFromIndia - 80) * 0.004;
      r.balancedScore = round(
        0.35 * norm(r.costMonthly, 'costMonthly')
        + 0.40 * norm(r.co2KgMonthly, 'co2KgMonthly')
        + 0.25 * norm(r.latencyMsFromIndia, 'latencyMsFromIndia')
        + latencyPenalty, 4);
    });
    function pick(key, dir) {
      return regions.slice().sort(function (a, b) { return dir * (a[key] - b[key]); })[0];
    }
    var cheapest = pick('costMonthly', 1), greenest = pick('co2KgMonthly', 1);
    var balanced = pick('balancedScore', 1);
    function describe(r, rationale) {
      return { cloud: r.cloud, region: r.region, label: r.label, estimate: true,
        costMonthly: r.costMonthly, co2KgMonthly: r.co2KgMonthly,
        latencyMsFromIndia: r.latencyMsFromIndia, renewablePct: r.renewablePct,
        rationale: rationale };
    }
    return {
      simulated: true, estimate: true,
      note: 'All prices, PUE and carbon intensities are labelled estimates for relative comparison, not live cloud quotes.',
      inputs: { requestsPerDay: requestsPerDay, computeHours: computeHours, storageGb: storageGb },
      regions: regions,
      pareto: pareto,
      recommendation: {
        cheapest: describe(cheapest, 'Lowest simulated monthly cost ($' + cheapest.costMonthly +
          '), but ' + cheapest.latencyMsFromIndia + 'ms from India and ' +
          cheapest.co2KgMonthly + ' kg CO2/month — best only if latency and carbon do not matter.'),
        greenest: describe(greenest, 'Lowest simulated emissions (' + greenest.co2KgMonthly +
          ' kg CO2/month, ' + greenest.renewablePct + '% renewable grid) at $' + greenest.costMonthly +
          '/month; trade-off is ' + greenest.latencyMsFromIndia + 'ms latency from India.'),
        balanced: describe(balanced, 'Best weighted balance of cost ($' + balanced.costMonthly +
          '/month), carbon (' + balanced.co2KgMonthly + ' kg CO2/month) and latency (' +
          balanced.latencyMsFromIndia + 'ms from India) — recommended default; it sits on or near the Pareto frontier, so no region beats it on cost and carbon together without a latency penalty.')
      }
    };
  }

  /* ================================================================== */
  /* 6. War-room replay — one scrub-able incident timeline              */
  /* ================================================================== */
  var WAR_ROOM = {
    'bad-deploy': {
      title: 'Bad deploy — payments v2.14.0', durationMin: 42, mttrMin: 34,
      rootCause: 'Null-reference in new tax-rounding path shipped without canary analysis; rollback to v2.13.2 restored service.',
      peakError: 0.184, onsetMin: 6, mitigationMin: 24,
      beats: [
        [6, 'chaos', 'Deploy v2.14.0 reaches 100%', 'GitOps sync completes; canary analysis gate was bypassed by an emergency-change label.', 'warn'],
        [8, 'metrics', '5xx burn rate 14.4x', 'Fast-burn alert fires; payments error rate climbing past 12%.', 'critical'],
        [9, 'logs', 'Log burst: NullReferenceException', '4,800 errors/min from the tax-rounding module; stack traces point at the new code path.', 'critical'],
        [11, 'traces', 'Trace degradation: checkout p99 4.8s', 'Checkout traces show retries amplifying load 3.1x against payments.', 'warn'],
        [13, 'agent', 'Agent correlates deploy with error onset', 'Change-correlation confidence 93%; rollback proposed inside guardrails.', 'info'],
        [16, 'comms', 'Status page: investigating', 'Comms agent posts first external update; support macro published.', 'info'],
        [24, 'agent', 'Rollback executed', 'GitOps revert to v2.13.2; stale ingress rule purged after first verify failure.', 'warn'],
        [31, 'metrics', 'Error rate back under SLO', '5xx at 0.3% for 3 consecutive windows; burn rate 0.4x.', 'info'],
        [34, 'comms', 'Status page: resolved', 'All-clear posted; postmortem drafted with full timeline attached.', 'info']
      ]
    },
    'db-connection-exhaustion': {
      title: 'DB connection exhaustion — orders', durationMin: 48, mttrMin: 39,
      rootCause: 'Idle-in-transaction session leak in the new orders build saturated the 200-connection pool; rollback + session termination + statement timeout fixed it.',
      peakError: 0.142, onsetMin: 8, mitigationMin: 30,
      beats: [
        [8, 'chaos', 'Connection wait queue starts growing', 'Pool waiters pass 50; orders p99 latency doubling every 4 minutes.', 'warn'],
        [12, 'metrics', 'Pool saturation 92%', 'Saturation alert fires; checkout success rate falling.', 'critical'],
        [14, 'logs', 'Log burst: pool timeout exceptions', 'Npgsql timeout errors at 2,100/min across orders pods.', 'critical'],
        [17, 'traces', 'Traces queue on DB span', 'Median trace spends 78% of its life waiting for a connection.', 'warn'],
        [20, 'agent', 'Agent blocks aggressive session-kill', 'Guardrail: killing all sessions would drop the payments writer; scoped fix chosen instead.', 'info'],
        [24, 'comms', 'Status page: degraded checkout', 'External update with customer impact estimate.', 'info'],
        [30, 'agent', 'Rollback + session cleanup executed', 'Leak-free build restored; idle-in-transaction sessions >60s terminated.', 'warn'],
        [37, 'metrics', 'Wait queue drained', 'Pool waiters at 3; error rate inside SLO.', 'info'],
        [39, 'comms', 'Status page: resolved', 'All-clear; connection-pool guardrails added to postmortem actions.', 'info']
      ]
    },
    'az-outage': {
      title: 'AZ outage — gateway capacity loss', durationMin: 55, mttrMin: 44,
      rootCause: 'Cloud fabric event isolated AZ-2; capacity rebalanced across surviving AZs with replica scale-up and non-critical request shedding.',
      peakError: 0.096, onsetMin: 5, mitigationMin: 34,
      beats: [
        [5, 'chaos', 'AZ-2 node pool unreachable', '39% of gateway endpoints fail health checks within 90 seconds.', 'critical'],
        [7, 'metrics', 'Healthy endpoints at 61%', 'Availability alert fires; p99 latency 3.2x baseline in AZ-1.', 'critical'],
        [10, 'logs', 'Log burst: upstream connect errors', 'Envoy 503s from AZ-2 upstreams at 6,300/min.', 'warn'],
        [14, 'traces', 'Trace latency concentrated in AZ-1', 'Surviving AZ absorbing load at 94% CPU; queueing visible in spans.', 'warn'],
        [18, 'agent', 'Agent proposes AZ rebalance plan', 'Cordon AZ-2, scale 1.6x in AZ-1/AZ-3, shed non-critical routes; DB failover blocked by guardrail.', 'info'],
        [22, 'comms', 'Status page: regional degradation', 'Customer update names the AZ event and expected mitigation.', 'info'],
        [34, 'agent', 'Rebalance complete', 'Replica targets reached; shedding rules active for batch traffic.', 'warn'],
        [42, 'metrics', 'p99 back within 1.2x baseline', 'Error rate under SLO for 3 windows.', 'info'],
        [44, 'comms', 'Status page: resolved', 'All-clear posted; AZ-2 remains cordoned pending cloud provider RCA.', 'info']
      ]
    },
    'memory-leak': {
      title: 'Memory leak — search OOMKill loop', durationMin: 64, mttrMin: 52,
      rootCause: 'Unbounded result cache from the cache-warmup change grew heap ~180MB/hour; feature-flag disable + rollback flattened the slope.',
      peakError: 0.071, onsetMin: 12, mitigationMin: 42,
      beats: [
        [12, 'chaos', 'First OOMKill in search', 'Pod restarted at 97% memory; heap slope alert had been trending for hours.', 'warn'],
        [18, 'metrics', 'GC pause p99 at 2.1s', 'Latency SLO burn starts; 3 OOMKills in 20 minutes.', 'critical'],
        [22, 'logs', 'Log burst: GC overhead limit exceeded', 'Full-GC logs dominate; search timeouts rising.', 'warn'],
        [27, 'traces', 'Traces stall in cache-warmup span', 'Warmup span duration grew 40x since the change window.', 'warn'],
        [31, 'agent', 'Agent identifies leak slope, not a spike', 'Limit raise proposed as a bridge; verify gate set on heap slope, not just headroom.', 'info'],
        [36, 'comms', 'Status page: search degraded', 'External update; core checkout explicitly unaffected.', 'info'],
        [42, 'agent', 'Cache feature flag disabled, rollback done', 'Heap slope flat within 10 minutes of the flag flip.', 'warn'],
        [50, 'metrics', 'Memory steady at 54%', 'No OOMKills for 20 minutes; p99 normal.', 'info'],
        [52, 'comms', 'Status page: resolved', 'All-clear; heap-slope alert promoted to paging.', 'info']
      ]
    },
    'cert-expiry': {
      title: 'TLS certificate expiry — edge', durationMin: 38, mttrMin: 30,
      rootCause: 'Edge wildcard certificate expired after ACME DNS-01 renewal silently failed post zone-migration; HTTP-01 issuance restored TLS.',
      peakError: 0.228, onsetMin: 4, mitigationMin: 22,
      beats: [
        [4, 'chaos', 'Wildcard certificate expires', 'TLS handshake failures begin at the edge; browsers hard-fail.', 'critical'],
        [6, 'metrics', 'Handshake failures 1,240/min', 'Synthetic checks red from all regions; traffic collapsing.', 'critical'],
        [8, 'logs', 'Log burst: certificate expired alerts', 'Ingress logs show expired-cert errors on every listener.', 'critical'],
        [11, 'traces', 'Traces stop at edge span', 'No downstream spans — requests never reach the gateway.', 'warn'],
        [14, 'agent', 'Agent traces renewal failure to DNS zone', 'DNS-01 challenge record points at the decommissioned zone; HTTP-01 path selected. TLS-downgrade idea blocked by security guardrail.', 'info'],
        [17, 'comms', 'Status page: site unreachable', 'Highest-severity external update with 15-minute cadence promised.', 'info'],
        [22, 'agent', 'New certificate issued and deployed', 'HTTP-01 issuance succeeds; edge listeners reloaded.', 'warn'],
        [28, 'metrics', 'Synthetic checks green', 'Handshake failures at 2/min; traffic recovering.', 'info'],
        [30, 'comms', 'Status page: resolved', 'All-clear; 21/7/1-day expiry alerts added as postmortem actions.', 'info']
      ]
    }
  };

  function warRoomReplay(scenarioId, seed) {
    var id = WAR_ROOM[scenarioId] ? scenarioId : 'bad-deploy';
    var s = WAR_ROOM[id];
    var rng = mulberry32(seed == null ? 9 : seed);

    var events = s.beats.map(function (b) {
      return { tMin: b[0], stream: b[1], title: b[2], detail: b[3], severity: b[4] };
    });
    // Ambient stream texture so every stream is present across the replay.
    events.push(
      { tMin: 2, stream: 'metrics', title: 'Baseline snapshot captured', detail: 'Pre-incident golden signals recorded for comparison.', severity: 'info' },
      { tMin: s.onsetMin + 3, stream: 'agent', title: 'War room assembled', detail: 'Incident commander, comms and remediation agents joined; timeline recording started.', severity: 'info' },
      { tMin: Math.max(3, s.mitigationMin - 4), stream: 'logs', title: 'Log volume peak', detail: 'Error-log ingest at 6.4x baseline; sampling raised to protect the pipeline.', severity: 'warn' },
      { tMin: s.mitigationMin + 5, stream: 'traces', title: 'Trace latency normalising', detail: 'p99 span duration trending back to baseline across services.', severity: 'info' },
      { tMin: s.durationMin - 2, stream: 'chaos', title: 'Fault window closed', detail: 'Injected/observed fault confirmed cleared; game-day guardrails restored.', severity: 'info' }
    );
    events.sort(function (a, b) { return a.tMin - b.tMin; });

    // Scrubber frames every 2 minutes: error curve rises after onset,
    // peaks before mitigation, then decays exponentially to baseline.
    var frames = [];
    for (var t = 0; t <= s.durationMin; t += 2) {
      var err;
      if (t < s.onsetMin) err = 0.002;
      else if (t < s.mitigationMin) {
        var rise = 1 - Math.exp(-(t - s.onsetMin) / 5);
        err = 0.002 + s.peakError * rise;
      } else {
        err = 0.002 + s.peakError * Math.exp(-(t - s.mitigationMin) / 4.5);
      }
      err = clamp(err + (rng() - 0.5) * 0.004, 0, 0.6);
      var active = t < s.onsetMin ? 1 : t < s.mitigationMin ? 4 : t < s.mttrMin ? 3 : 1;
      frames.push({
        tMin: t,
        errorRate: round(err, 4),
        p99Ms: Math.round(180 * (1 + err * 26) * (0.95 + rng() * 0.1)),
        activeAgents: active,
        logErrors: Math.round(err * 42000 + rng() * 60),
        health: round(clamp(1 - err * 2.6, 0.05, 1), 4)
      });
    }

    return {
      simulated: true, scenarioId: id, title: s.title, seed: seed == null ? 9 : seed,
      streams: ['agent', 'chaos', 'logs', 'traces', 'metrics', 'comms'],
      events: events,
      frames: frames,
      summary: {
        durationMin: s.durationMin,
        rootCause: s.rootCause,
        mttrMin: s.mttrMin,
        peakErrorRate: round(Math.max.apply(null, frames.map(function (f) { return f.errorRate; })), 4),
        onsetMin: s.onsetMin, mitigationMin: s.mitigationMin
      }
    };
  }

  /* ================================================================== */
  /* 7. Scenario catalogue                                              */
  /* ================================================================== */
  var WOW_SCENARIOS = [
    { id: 'digital-twin', kind: 'digitalTwin', title: 'Digital twin fault cascade',
      description: 'Inject a fault into a 10-service twin and watch health diffuse upstream through the dependency graph, then recover after mitigation.' },
    { id: 'db-connection-exhaustion', kind: 'selfHealingLoop', title: 'Self-healing: DB connection exhaustion',
      description: 'Guarded detect-diagnose-remediate-verify loop with a blocked aggressive action and a failed first verification.' },
    { id: 'bad-deploy', kind: 'selfHealingLoop', title: 'Self-healing: bad deploy',
      description: 'Autonomous rollback loop with canary-gate evidence and a destructive-action guardrail.' },
    { id: 'predictive-autoscaling', kind: 'predictiveAutoscaling', title: 'Predictive vs reactive autoscaling',
      description: 'Forecast-driven pre-scaling against a diurnal-plus-spike traffic shape, compared with lagged threshold HPA.' },
    { id: 'attack-graph', kind: 'attackGraph', title: 'Attack graph to the crown jewel',
      description: 'Every simple path from the internet to the orders DB, per-node blast radius, and a greedy cut set of fixes.' },
    { id: 'carbon-cost', kind: 'carbonCostOptimizer', title: 'Carbon / cost region optimizer',
      description: 'Azure + AWS regions compared on simulated cost, CO2 and latency from India, with a Pareto frontier.' },
    { id: 'war-room-bad-deploy', kind: 'warRoomReplay', scenarioId: 'bad-deploy', title: 'War-room replay: bad deploy',
      description: 'Unified scrub-able timeline merging agent, chaos, log, trace, metric and comms streams.' },
    { id: 'war-room-az-outage', kind: 'warRoomReplay', scenarioId: 'az-outage', title: 'War-room replay: AZ outage',
      description: 'Capacity loss and rebalance across surviving availability zones.' },
    { id: 'war-room-cert-expiry', kind: 'warRoomReplay', scenarioId: 'cert-expiry', title: 'War-room replay: cert expiry',
      description: 'Expired edge certificate, failed ACME renewal, and the HTTP-01 recovery.' }
  ];

  var api = {
    mulberry32: mulberry32,
    digitalTwin: digitalTwin,
    selfHealingLoop: selfHealingLoop,
    predictiveAutoscaling: predictiveAutoscaling,
    attackGraph: attackGraph,
    carbonCostOptimizer: carbonCostOptimizer,
    warRoomReplay: warRoomReplay,
    WOW_SCENARIOS: WOW_SCENARIOS,
    HEALING_SCENARIOS: Object.keys(HEALING_SCENARIOS),
    WAR_ROOM_SCENARIOS: Object.keys(WAR_ROOM)
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.AegisWow = api;
})(typeof window !== 'undefined' ? window : globalThis);
