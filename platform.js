/*
 * AegisOps Platform — pure simulation logic for the SRE Command Center.
 * No DOM access, no Date.now(), no Math.random(): every function takes plain
 * inputs and returns plain outputs, and any pseudo-randomness comes from a
 * seeded PRNG, so results are fully deterministic and testable under
 * `node --test` as well as in the browser (global `AegisPlatform`).
 */
(function (global) {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  function num(value, fallback) {
    var n = Number(value);
    return Number.isFinite(n) ? n : (fallback || 0);
  }
  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
  function round(n, places) {
    var f = Math.pow(10, places || 0);
    return Math.round(n * f) / f;
  }
  function clone(obj) { return JSON.parse(JSON.stringify(obj)); }

  // mulberry32: tiny deterministic PRNG. Same seed -> same sequence, always.
  function prng(seed) {
    var a = (seed >>> 0) || 1;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // FNV-1a string hash, used for seeds and alert fingerprints.
  function hashStr(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  /* ------------------------------------------------------------------ */
  /* 1. Service topology                                                 */
  /* ------------------------------------------------------------------ */

  // deps = services this service calls (its downstream dependencies).
  // baseErrorRate is a fraction (0.002 = 0.2%); baseCpu is percent.
  var SERVICES = [
    { name: 'api-gateway',   deps: ['auth', 'orders', 'search'],        replicas: 4, baseLatencyMs: 45,  baseErrorRate: 0.002, baseCpu: 38, tier: 'critical', az: 'az-1' },
    { name: 'orders',        deps: ['payments', 'inventory', 'notifications'], replicas: 3, baseLatencyMs: 120, baseErrorRate: 0.003, baseCpu: 44, tier: 'critical', az: 'az-1' },
    { name: 'payments',      deps: ['auth'],                            replicas: 3, baseLatencyMs: 180, baseErrorRate: 0.002, baseCpu: 35, tier: 'critical', az: 'az-2' },
    { name: 'inventory',     deps: [],                                  replicas: 3, baseLatencyMs: 60,  baseErrorRate: 0.001, baseCpu: 30, tier: 'high',     az: 'az-2' },
    { name: 'auth',          deps: [],                                  replicas: 3, baseLatencyMs: 35,  baseErrorRate: 0.001, baseCpu: 28, tier: 'critical', az: 'az-1' },
    { name: 'notifications', deps: [],                                  replicas: 2, baseLatencyMs: 90,  baseErrorRate: 0.004, baseCpu: 25, tier: 'medium',   az: 'az-3' },
    { name: 'search',        deps: ['inventory'],                       replicas: 3, baseLatencyMs: 75,  baseErrorRate: 0.003, baseCpu: 52, tier: 'high',     az: 'az-3' },
    { name: 'worker',        deps: ['inventory', 'notifications'],      replicas: 2, baseLatencyMs: 250, baseErrorRate: 0.005, baseCpu: 60, tier: 'medium',   az: 'az-3' }
  ];
  var SERVICE_BY_NAME = {};
  SERVICES.forEach(function (s) { SERVICE_BY_NAME[s.name] = s; });

  // How much of a dependency's degradation a caller inherits. Circuit
  // breakers / fallbacks absorb the rest — that is the damping.
  var COUPLING = 0.55;
  // Weight of each service in the system-wide error rate (entry points and
  // revenue paths count most).
  var ERROR_WEIGHT = {
    'api-gateway': 5, 'orders': 3, 'payments': 2, 'search': 2,
    'auth': 1.5, 'inventory': 1.5, 'notifications': 1, 'worker': 1
  };

  function healthOf(degradation) {
    if (degradation < 0.08) return 'healthy';
    if (degradation < 0.35) return 'degraded';
    if (degradation < 0.7) return 'critical';
    return 'down';
  }

  /*
   * simulateTopology({ticks, failures, trafficMultiplier})
   * failures maps service name -> severity 0..1 (1 = fully down).
   * The fault is held for the first ~40% of ticks, then mitigation kicks in
   * and severity decays exponentially (recovery). Degradation propagates
   * from a failing dependency to its dependents each tick, damped by
   * COUPLING and by per-tick smoothing, so blast radius grows gradually
   * rather than instantly — like a real cascading failure.
   */
  function simulateTopology(input) {
    input = input || {};
    var ticks = Math.max(1, Math.round(num(input.ticks, 20)));
    var traffic = clamp(num(input.trafficMultiplier, 1), 0.1, 10);
    var failures = input.failures || {};

    var direct = {};
    SERVICES.forEach(function (s) {
      direct[s.name] = clamp(num(failures[s.name], 0), 0, 1);
    });
    var directlyFailed = SERVICES
      .filter(function (s) { return direct[s.name] > 0; })
      .map(function (s) { return s.name; });

    var rand = prng(42 + hashStr(JSON.stringify(direct) + ':' + traffic));
    var state = {};      // current degradation 0..1 per service
    var maxState = {};
    SERVICES.forEach(function (s) { state[s.name] = 0; maxState[s.name] = 0; });

    var holdTicks = Math.max(1, Math.floor(ticks * 0.4));
    var recoveryTau = Math.max(1, ticks * 0.25);
    var outTicks = [];
    var peakErrorRate = 0;
    var minAvailability = 100;

    for (var tick = 0; tick < ticks; tick++) {
      // Fault holds, then mitigation/recovery decays it.
      var faultScale = tick < holdTicks
        ? 1
        : Math.exp(-(tick - holdTicks + 1) / recoveryTau);

      // Compute targets from the previous tick's state (propagation takes
      // a tick per hop), then smooth toward them (damping).
      var next = {};
      SERVICES.forEach(function (s) {
        var inherited = 0;
        if (s.deps.length) {
          var survive = 1;
          s.deps.forEach(function (d) {
            survive *= 1 - clamp(state[d] * COUPLING, 0, 1);
          });
          inherited = 1 - survive;
        }
        var target = Math.max(direct[s.name] * faultScale, inherited);
        // Recover a little faster than we degrade: mitigations (circuit
        // breakers, scale-out) help once they engage.
        var alpha = target > state[s.name] ? 0.5 : 0.65;
        next[s.name] = clamp(state[s.name] + (target - state[s.name]) * alpha, 0, 1);
      });
      state = next;

      var services = {};
      var weightedErr = 0, weightSum = 0;
      SERVICES.forEach(function (s) {
        var deg = state[s.name];
        maxState[s.name] = Math.max(maxState[s.name], deg);
        var errorRate = clamp(
          s.baseErrorRate + deg * 0.85, 0, 0.98);
        var jitter = 0.98 + rand() * 0.04; // ±2%, seeded/deterministic
        var latencyMs = s.baseLatencyMs *
          (1 + deg * 4) * Math.sqrt(traffic) * jitter;
        var cpu = clamp(
          s.baseCpu * traffic * (1 + deg * 0.6) * jitter, 0, 99);
        var replicas = Math.max(0, Math.round(
          s.replicas * (1 - direct[s.name] * faultScale)));
        services[s.name] = {
          health: healthOf(deg),
          errorRate: round(errorRate, 4),
          latencyMs: round(latencyMs, 1),
          cpu: round(cpu, 1),
          replicas: replicas
        };
        var w = ERROR_WEIGHT[s.name] || 1;
        weightedErr += errorRate * w;
        weightSum += w;
      });

      var systemErrorRate = round(weightedErr / weightSum, 4);
      var availability = round((1 - systemErrorRate) * 100, 3);
      peakErrorRate = Math.max(peakErrorRate, systemErrorRate);
      minAvailability = Math.min(minAvailability, availability);
      outTicks.push({
        tick: tick,
        services: services,
        systemErrorRate: systemErrorRate,
        availability: availability
      });
    }

    var blastRadius = SERVICES
      .filter(function (s) {
        return direct[s.name] === 0 && maxState[s.name] >= 0.08;
      })
      .map(function (s) { return s.name; });
    var affectedCount = directlyFailed.length + blastRadius.length;

    var verdict;
    if (peakErrorRate < 0.01) {
      verdict = 'Healthy — no meaningful user impact; error budget untouched.';
    } else if (peakErrorRate < 0.05) {
      verdict = 'Degraded — contained impact, blast radius limited; monitor burn rate.';
    } else if (peakErrorRate < 0.2) {
      verdict = 'Major incident — cascading degradation across dependents; mitigate the root dependency first.';
    } else {
      verdict = 'Severe outage — system-wide failure; page the incident commander and shed load.';
    }

    return {
      ticks: outTicks,
      blastRadius: blastRadius,
      summary: {
        peakErrorRate: round(peakErrorRate, 4),
        minAvailability: round(minAvailability, 3),
        affectedCount: affectedCount,
        verdict: verdict
      }
    };
  }

  /* ------------------------------------------------------------------ */
  /* 2. Chaos experiments                                                */
  /* ------------------------------------------------------------------ */

  // impact = steady-state extra error rate (fraction) while fault is active.
  var FAULTS = {
    'pod-kill': {
      impact: 0.08, detectMin: 1, recoveryFactor: 0.3,
      inject: 'Delete 1 pod of the target deployment (kubectl delete pod)',
      symptom: 'Replica count below desired; brief 5xx from in-flight requests',
      steps: [
        ['ReplicaSet controller creates a replacement pod', 'Kubernetes self-healing replaces the killed pod'],
        ['Readiness probe gates traffic to the new pod', 'No traffic until the replacement passes readiness'],
        ['HPA holds replica count steady', 'HPA sees no sustained CPU change, so no scale event']
      ],
      mitigations: [
        'PodDisruptionBudget (minAvailable) so voluntary disruptions never take the last replica',
        'Readiness probes + preStop hook with connection draining for graceful termination',
        'At least 2 replicas spread across AZs (topologySpreadConstraints)'
      ]
    },
    'az-failure': {
      impact: 0.45, detectMin: 2, recoveryFactor: 0.6,
      inject: 'Isolate one availability zone (network partition / node cordon + drain)',
      symptom: 'All pods and nodes in the AZ unreachable; ~1/3 of capacity lost',
      steps: [
        ['Load balancer health checks eject the failed AZ', 'Traffic shifts to surviving AZs within seconds'],
        ['HPA scales up in surviving AZs', 'HPA adds replicas to absorb shifted traffic'],
        ['Circuit breakers open for AZ-pinned dependencies', 'Callers fail fast instead of timing out on dead endpoints'],
        ['Cluster autoscaler provisions nodes in healthy AZs', 'Replacement capacity comes up outside the failed AZ']
      ],
      mitigations: [
        'Multi-AZ node pools with topologySpreadConstraints (maxSkew 1)',
        'Stateless services + replicated data tier with automatic failover',
        'Capacity headroom: run at <=66% so 2 of 3 AZs can carry peak load'
      ]
    },
    'latency': {
      impact: 0.12, detectMin: 2, recoveryFactor: 0.2,
      inject: 'Inject +800ms latency on the target (tc netem / service-mesh fault injection)',
      symptom: 'p99 latency spikes; thread/connection pools start queueing',
      steps: [
        ['Client timeouts fire and retry with backoff + jitter', 'Exponential backoff with full jitter prevents a retry storm'],
        ['Circuit breaker opens on the slow dependency', 'Fail fast and serve degraded/fallback responses'],
        ['HPA scales callers on CPU/queue depth', 'Extra replicas drain the backed-up request queue'],
        ['Circuit breaker half-opens to probe recovery', 'A trickle of test requests checks latency before closing']
      ],
      mitigations: [
        'Aggressive client timeouts (deadline propagation) on every hop',
        'Circuit breakers + bulkheads so one slow dependency cannot exhaust pools',
        'Retry budget: cap retries at ~10% of requests, always with backoff + jitter'
      ]
    },
    'packet-loss': {
      impact: 0.25, detectMin: 3, recoveryFactor: 0.25,
      inject: 'Drop 30% of packets to/from the target (tc netem loss 30%)',
      symptom: 'TCP retransmissions, connection resets, intermittent 5xx',
      steps: [
        ['Retries with backoff + jitter absorb transient loss', 'Idempotent requests succeed on retry'],
        ['Circuit breaker opens for the lossy endpoint', 'Traffic shifts to healthy replicas/AZs'],
        ['Queue buffering smooths async paths', 'Messages wait in queue instead of being dropped'],
        ['Circuit breaker half-opens as loss clears', 'Gradual traffic restoration avoids a thundering herd']
      ],
      mitigations: [
        'Idempotency keys on all mutating APIs so retries are safe',
        'Connection pooling with keep-alive tuning and TCP retransmission monitoring',
        'Multi-AZ endpoints so lossy paths can be ejected by health checks'
      ]
    },
    'db-failover': {
      impact: 0.35, detectMin: 2, recoveryFactor: 0.5,
      inject: 'Force primary database failover to the standby replica',
      symptom: 'Write errors and connection resets during promotion; replica lag spike',
      steps: [
        ['Connection pools detect dead primary and reconnect', 'Pools recycle connections to the promoted standby'],
        ['Queue buffering holds writes during promotion', 'Async writes buffer instead of erroring to users'],
        ['Read traffic served from replicas / cache', 'Reads stay available while writes pause briefly'],
        ['Retry with backoff + jitter replays failed writes', 'Idempotent writes land once the new primary accepts traffic']
      ],
      mitigations: [
        'Managed DB with automatic failover (Azure SQL / RDS Multi-AZ) and tested RTO',
        'Connection pool retry + DNS TTL kept low so endpoints re-resolve fast',
        'Write-ahead queue buffering for non-interactive writes'
      ]
    },
    'noisy-neighbor': {
      impact: 0.15, detectMin: 4, recoveryFactor: 0.3,
      inject: 'Run a CPU/memory stress pod on the same node as the target',
      symptom: 'CPU throttling and latency jitter on co-located pods',
      steps: [
        ['CPU limits throttle the noisy pod', 'cgroup limits contain the blast radius to the offender'],
        ['HPA scales the target on rising CPU', 'Extra replicas spread load off the contended node'],
        ['Scheduler rebalances pods across nodes', 'Descheduler evicts pods from the hot node'],
        ['Vertical pod autoscaler flags undersized requests', 'Right-sizing recommendations recorded for the next deploy']
      ],
      mitigations: [
        'CPU/memory requests AND limits on every container (enforced by policy)',
        'Dedicated node pools / taints for latency-sensitive tiers',
        'ResourceQuota per namespace so one team cannot starve the cluster'
      ]
    }
  };

  function chaosExperiment(input) {
    input = input || {};
    var fault = input.fault || 'pod-kill';
    var profile = FAULTS[fault];
    if (!profile) {
      throw new RangeError('Unknown fault "' + fault + '". Valid faults: ' +
        Object.keys(FAULTS).join(', '));
    }
    var target = input.target || 'orders';
    var durationMin = Math.max(1, num(input.durationMin, 10));
    var sloTarget = clamp(num(input.sloTarget, 99.9), 0, 99.999);

    var recoveryMin = round(
      Math.max(1, durationMin * profile.recoveryFactor), 1);

    var timeline = [
      { tMin: 0, event: 'Fault injected', detail: profile.inject + ' — target: ' + target },
      { tMin: profile.detectMin, event: 'Detected', detail: 'Alert fires: ' + profile.symptom }
    ];
    profile.steps.forEach(function (step, i) {
      var t = profile.detectMin +
        (durationMin - profile.detectMin) * (i + 1) / (profile.steps.length + 1);
      timeline.push({
        tMin: round(Math.max(profile.detectMin + 0.5, t), 1),
        event: step[0],
        detail: step[1]
      });
    });
    timeline.push({
      tMin: round(durationMin, 1),
      event: 'Fault removed',
      detail: 'Experiment window ends; fault injection stopped on ' + target
    });
    timeline.push({
      tMin: round(durationMin + recoveryMin, 1),
      event: 'Recovered',
      detail: 'Error rate and latency back to baseline; SLO burn rate normal'
    });
    timeline.sort(function (a, b) { return a.tMin - b.tMin; });

    // SLO math over a 30-day window.
    var windowMin = 30 * 24 * 60;
    var allowedDowntimeMin = (1 - sloTarget / 100) * windowMin;
    var downtimeEquivalentMin = round(
      durationMin * profile.impact + recoveryMin * profile.impact * 0.3, 2);
    var errorBudgetConsumedPct = allowedDowntimeMin > 0
      ? round(downtimeEquivalentMin / allowedDowntimeMin * 100, 2)
      : 100;
    // Instantaneous burn rate while the fault is active.
    var burnRate = (1 - sloTarget / 100) > 0
      ? round(profile.impact / (1 - sloTarget / 100), 1)
      : 0;

    var verdict;
    if (errorBudgetConsumedPct < 10) {
      verdict = 'Hypothesis holds — system absorbed the ' + fault +
        ' fault within error budget. Safe to run in production game days.';
    } else if (errorBudgetConsumedPct < 50) {
      verdict = 'Partially resilient — survived ' + fault +
        ' but burned a meaningful share of the error budget. Fix mitigations before repeating.';
    } else {
      verdict = 'Hypothesis rejected — ' + fault +
        ' on ' + target + ' would exhaust the error budget. Do not run in production until hardened.';
    }

    return {
      fault: fault,
      target: target,
      timeline: timeline,
      mitigations: profile.mitigations.slice(),
      sloImpact: {
        downtimeEquivalentMin: downtimeEquivalentMin,
        errorBudgetConsumedPct: errorBudgetConsumedPct,
        burnRate: burnRate
      },
      recoveryMin: recoveryMin,
      verdict: verdict
    };
  }

  /* ------------------------------------------------------------------ */
  /* 3. HPA simulation                                                   */
  /* ------------------------------------------------------------------ */

  /*
   * Traffic is a trapezoid: ramp base->peak over rampMin, hold, then ramp
   * back down over the final rampMin. perPodRps is one pod's capacity at
   * 100% CPU, so at cpuTarget a pod should carry perPodRps*cpuTarget/100.
   * Scale-up is immediate; scale-down follows the Kubernetes HPA default
   * 5-minute stabilization window (only scale down to the highest desired
   * count seen in the last 5 minutes, and only if desired stayed below
   * current for the whole window).
   */
  function hpaSimulate(input) {
    input = input || {};
    var baseRps = Math.max(0, num(input.baseRps, 200));
    var peakRps = Math.max(baseRps, num(input.peakRps, 2000));
    var durationMin = Math.max(1, Math.round(num(input.durationMin, 60)));
    var rampMin = clamp(num(input.rampMin, 10), 1, Math.max(1, durationMin / 2));
    var cpuTarget = clamp(num(input.cpuTarget, 60), 10, 95);
    var perPodRps = Math.max(1, num(input.perPodRps, 150));
    var minReplicas = Math.max(1, Math.round(num(input.minReplicas, 2)));
    var maxReplicas = Math.max(minReplicas, Math.round(num(input.maxReplicas, 30)));
    var costPerPodHour = Math.max(0, num(input.costPerPodHour, 0.05));
    var STABILIZATION_MIN = 5;

    function rpsAt(t) {
      if (t < rampMin) return baseRps + (peakRps - baseRps) * (t / rampMin);
      if (t > durationMin - rampMin) {
        return baseRps + (peakRps - baseRps) *
          Math.max(0, (durationMin - t) / rampMin);
      }
      return peakRps;
    }
    function desiredAt(rps) {
      var effectivePerPod = perPodRps * cpuTarget / 100;
      return clamp(Math.ceil(rps / effectivePerPod), minReplicas, maxReplicas);
    }

    var points = [];
    var scaleEvents = [];
    var desiredHistory = [];
    var replicas = desiredAt(rpsAt(0));
    var peakReplicas = replicas;
    var replicaSum = 0;
    var throttledRps = 0; // peak excess rps the fleet could not serve

    for (var t = 0; t <= durationMin; t++) {
      var rps = rpsAt(t);
      var desired = desiredAt(rps);
      desiredHistory.push(desired);

      if (desired > replicas) {
        scaleEvents.push({
          t: t, from: replicas, to: desired,
          reason: 'scale-up: desired ' + desired + ' replicas for ' +
            Math.round(rps) + ' rps at ' + cpuTarget + '% CPU target'
        });
        replicas = desired;
      } else if (desired < replicas && t >= STABILIZATION_MIN) {
        var window = desiredHistory.slice(t - STABILIZATION_MIN + 1, t + 1);
        var allLower = window.every(function (d) { return d < replicas; });
        if (allLower) {
          var to = Math.max.apply(null, window);
          if (to < replicas) {
            scaleEvents.push({
              t: t, from: replicas, to: to,
              reason: 'scale-down: desired stayed below ' + replicas +
                ' for the ' + STABILIZATION_MIN + 'm stabilization window'
            });
            replicas = to;
          }
        }
      }

      var capacity = replicas * perPodRps;
      throttledRps = Math.max(throttledRps, rps - capacity);
      var cpuPct = capacity > 0 ? rps / capacity * 100 : 0;
      points.push({
        t: t,
        rps: round(rps, 1),
        replicas: replicas,
        cpuPct: round(cpuPct, 1)
      });
      peakReplicas = Math.max(peakReplicas, replicas);
      replicaSum += replicas;
    }

    var avgReplicas = round(replicaSum / points.length, 2);
    var costUsd = round(avgReplicas * (durationMin / 60) * costPerPodHour, 4);

    return {
      points: points,
      peakReplicas: peakReplicas,
      avgReplicas: avgReplicas,
      costUsd: costUsd,
      scaleEvents: scaleEvents,
      throttledRps: round(Math.max(0, throttledRps), 1)
    };
  }

  /* ------------------------------------------------------------------ */
  /* 4. GitOps (Argo CD style)                                           */
  /* ------------------------------------------------------------------ */

  function gitopsState() {
    var desired = [
      { kind: 'Namespace', name: 'aegisops', namespace: '', wave: -2,
        fields: { labels: 'team=platform,env=prod' } },
      { kind: 'ConfigMap', name: 'aegisops-config', namespace: 'aegisops', wave: -1,
        fields: { dataHash: 'sha256:9f2c1a', logLevel: 'info' } },
      { kind: 'Secret', name: 'aegisops-secrets', namespace: 'aegisops', wave: -1,
        fields: { dataHash: 'sha256:77bd04' } },
      { kind: 'Deployment', name: 'api-gateway', namespace: 'aegisops', wave: 0,
        fields: { image: 'aegisops/api-gateway:1.4.2', replicas: 4 } },
      { kind: 'Deployment', name: 'orders', namespace: 'aegisops', wave: 0,
        fields: { image: 'aegisops/orders:2.1.0', replicas: 3 } },
      { kind: 'Service', name: 'api-gateway', namespace: 'aegisops', wave: 1,
        fields: { port: 443, type: 'LoadBalancer' } },
      { kind: 'HorizontalPodAutoscaler', name: 'orders', namespace: 'aegisops', wave: 1,
        fields: { minReplicas: 3, maxReplicas: 12, cpuTarget: 60 } },
      { kind: 'Ingress', name: 'aegisops', namespace: 'aegisops', wave: 2,
        fields: { host: 'api.aegisops.example.com', tls: true } }
    ];
    // Live state has drifted: stale image, scaled-down orders, a deleted
    // ConfigMap, and a hand-created debug deployment nobody declared.
    var live = [
      { kind: 'Namespace', name: 'aegisops', namespace: '', wave: -2,
        fields: { labels: 'team=platform,env=prod' } },
      { kind: 'Secret', name: 'aegisops-secrets', namespace: 'aegisops', wave: -1,
        fields: { dataHash: 'sha256:77bd04' } },
      { kind: 'Deployment', name: 'api-gateway', namespace: 'aegisops', wave: 0,
        fields: { image: 'aegisops/api-gateway:1.4.0', replicas: 4 } },
      { kind: 'Deployment', name: 'orders', namespace: 'aegisops', wave: 0,
        fields: { image: 'aegisops/orders:2.1.0', replicas: 2 } },
      { kind: 'Service', name: 'api-gateway', namespace: 'aegisops', wave: 1,
        fields: { port: 443, type: 'LoadBalancer' } },
      { kind: 'HorizontalPodAutoscaler', name: 'orders', namespace: 'aegisops', wave: 1,
        fields: { minReplicas: 3, maxReplicas: 12, cpuTarget: 60 } },
      { kind: 'Ingress', name: 'aegisops', namespace: 'aegisops', wave: 2,
        fields: { host: 'api.aegisops.example.com', tls: true } },
      { kind: 'Deployment', name: 'debug-tools', namespace: 'aegisops', wave: 0,
        fields: { image: 'busybox:latest', replicas: 1 } }
    ];
    return { desired: clone(desired), live: clone(live) };
  }

  function resourceKey(r) {
    return r.kind + '/' + (r.namespace || '') + '/' + r.name;
  }

  function gitopsDiff(desired, live) {
    if (!desired || !live) {
      var state = gitopsState();
      desired = desired || state.desired;
      live = live || state.live;
    }
    var liveByKey = {};
    live.forEach(function (r) { liveByKey[resourceKey(r)] = r; });
    var desiredKeys = {};

    var resources = [];
    var summary = { synced: 0, outOfSync: 0, missing: 0, orphaned: 0 };

    desired.forEach(function (d) {
      desiredKeys[resourceKey(d)] = true;
      var l = liveByKey[resourceKey(d)];
      if (!l) {
        summary.missing++;
        resources.push({
          kind: d.kind, name: d.name, namespace: d.namespace || '',
          wave: d.wave, status: 'Missing', health: 'Missing',
          diffs: Object.keys(d.fields || {}).map(function (f) {
            return { field: f, desired: d.fields[f], live: null };
          })
        });
        return;
      }
      var fields = {};
      Object.keys(d.fields || {}).forEach(function (f) { fields[f] = true; });
      Object.keys(l.fields || {}).forEach(function (f) { fields[f] = true; });
      var diffs = Object.keys(fields).filter(function (f) {
        return JSON.stringify((d.fields || {})[f]) !==
          JSON.stringify((l.fields || {})[f]);
      }).map(function (f) {
        return {
          field: f,
          desired: (d.fields || {})[f] === undefined ? null : d.fields[f],
          live: (l.fields || {})[f] === undefined ? null : l.fields[f]
        };
      });
      if (diffs.length) {
        summary.outOfSync++;
        resources.push({
          kind: d.kind, name: d.name, namespace: d.namespace || '',
          wave: d.wave, status: 'OutOfSync', health: 'Degraded', diffs: diffs
        });
      } else {
        summary.synced++;
        resources.push({
          kind: d.kind, name: d.name, namespace: d.namespace || '',
          wave: d.wave, status: 'Synced', health: 'Healthy', diffs: []
        });
      }
    });

    live.forEach(function (l) {
      if (desiredKeys[resourceKey(l)]) return;
      summary.orphaned++;
      resources.push({
        kind: l.kind, name: l.name, namespace: l.namespace || '',
        wave: l.wave, status: 'Orphaned', health: 'Unknown',
        diffs: Object.keys(l.fields || {}).map(function (f) {
          return { field: f, desired: null, live: l.fields[f] };
        })
      });
    });

    resources.sort(function (a, b) {
      return a.wave - b.wave || resourceKey(a).localeCompare(resourceKey(b));
    });

    var drifted = summary.outOfSync + summary.missing + summary.orphaned;
    summary.health = summary.missing > 0 ? 'Missing'
      : drifted > 0 ? 'Degraded' : 'Healthy';
    summary.syncStatus = drifted > 0 ? 'OutOfSync' : 'Synced';

    // Sync plan: apply/create in ascending wave order, prune orphans last
    // (Argo CD prunes after the new state is healthy).
    var waves = {};
    var maxWave = 0;
    resources.forEach(function (r) {
      maxWave = Math.max(maxWave, r.wave);
      if (r.status === 'Synced' || r.status === 'Orphaned') return;
      if (!waves[r.wave]) waves[r.wave] = [];
      waves[r.wave].push({
        action: r.status === 'Missing' ? 'Create' : 'Apply',
        kind: r.kind, name: r.name, namespace: r.namespace,
        reason: r.status === 'Missing'
          ? 'declared in Git but absent in cluster'
          : 'live fields drifted: ' + r.diffs.map(function (d) { return d.field; }).join(', ')
      });
    });
    var syncPlan = Object.keys(waves)
      .map(Number)
      .sort(function (a, b) { return a - b; })
      .map(function (w) { return { wave: w, actions: waves[w] }; });
    var orphans = resources.filter(function (r) { return r.status === 'Orphaned'; });
    if (orphans.length) {
      syncPlan.push({
        wave: maxWave + 1,
        actions: orphans.map(function (r) {
          return {
            action: 'Prune', kind: r.kind, name: r.name, namespace: r.namespace,
            reason: 'exists in cluster but not declared in Git (prune: true)'
          };
        })
      });
    }

    return { resources: resources, summary: summary, syncPlan: syncPlan };
  }

  function argocdApplicationYaml(input) {
    input = input || {};
    var name = input.name || 'aegisops';
    var repoUrl = input.repoUrl ||
      'https://github.com/Subhasis0007/sre-command-center';
    var path = input.path || 'deploy/helm/aegisops';
    var namespace = input.namespace || 'aegisops';
    return [
      '# Argo CD Application — generated by AegisOps (SRE Command Center)',
      '# Sync waves: annotate resources with argocd.argoproj.io/sync-wave: "<n>"',
      '# (lower waves sync first: Namespace -2, ConfigMap/Secret -1,',
      '#  Deployments 0, Service/HPA 1, Ingress 2).',
      'apiVersion: argoproj.io/v1alpha1',
      'kind: Application',
      'metadata:',
      '  name: ' + name,
      '  namespace: argocd',
      '  finalizers:',
      '    - resources-finalizer.argocd.argoproj.io',
      'spec:',
      '  project: default',
      '  source:',
      '    repoURL: ' + repoUrl,
      '    targetRevision: HEAD',
      '    path: ' + path,
      '  destination:',
      '    server: https://kubernetes.default.svc',
      '    namespace: ' + namespace,
      '  syncPolicy:',
      '    automated:',
      '      prune: true      # delete resources removed from Git (orphans)',
      '      selfHeal: true   # revert manual kubectl drift automatically',
      '      allowEmpty: false',
      '    syncOptions:',
      '      - CreateNamespace=true',
      '      - PrunePropagationPolicy=foreground',
      '    retry:',
      '      limit: 5',
      '      backoff:',
      '        duration: 5s',
      '        factor: 2',
      '        maxDuration: 3m',
      ''
    ].join('\n');
  }

  /* ------------------------------------------------------------------ */
  /* 5. Policy evaluation (Kyverno-style)                                */
  /* ------------------------------------------------------------------ */

  function imageTag(image) {
    if (!image) return null;
    var noDigest = String(image).split('@')[0];
    var lastSlash = noDigest.lastIndexOf('/');
    var lastColon = noDigest.lastIndexOf(':');
    if (lastColon <= lastSlash) return null; // no tag => implicit :latest
    return noDigest.slice(lastColon + 1);
  }

  var POLICY_RULES = [
    {
      id: 'no-latest-tag', name: 'Image must not use the :latest tag',
      severity: 'high',
      check: function (s) {
        var tag = imageTag(s.image);
        return !!s.image && tag !== null && tag !== 'latest';
      },
      remediation: 'Pin the image to an immutable version tag or digest instead of :latest.'
    },
    {
      id: 'pinned-image', name: 'Image pinned to a semver tag or digest',
      severity: 'medium',
      check: function (s) {
        if (!s.image) return false;
        if (String(s.image).indexOf('@sha256:') !== -1) return true;
        var tag = imageTag(s.image);
        return !!tag && /^v?\d+\.\d+\.\d+/.test(tag);
      },
      remediation: 'Use a semantic-version tag (e.g. 1.4.2) or a sha256 digest so deploys are reproducible.'
    },
    {
      id: 'min-replicas', name: 'At least 2 replicas for availability',
      severity: 'high',
      check: function (s) { return num(s.replicas, 0) >= 2; },
      remediation: 'Run at least 2 replicas (spread across AZs) so a pod/node loss is not an outage.'
    },
    {
      id: 'resource-requests', name: 'CPU and memory requests set',
      severity: 'high',
      check: function (s) { return !!s.cpuRequest && !!s.memRequest; },
      remediation: 'Set resources.requests.cpu and resources.requests.memory so the scheduler and HPA work correctly.'
    },
    {
      id: 'resource-limits', name: 'CPU and memory limits set',
      severity: 'medium',
      check: function (s) { return !!s.cpuLimit && !!s.memLimit; },
      remediation: 'Set resources.limits.cpu and resources.limits.memory to contain noisy-neighbor blast radius.'
    },
    {
      id: 'non-root', name: 'Container must not run as root',
      severity: 'critical',
      check: function (s) { return s.runAsRoot !== true; },
      remediation: 'Set securityContext.runAsNonRoot: true and a non-zero runAsUser.'
    },
    {
      id: 'not-privileged', name: 'Container must not be privileged',
      severity: 'critical',
      check: function (s) { return s.privileged !== true; },
      remediation: 'Remove securityContext.privileged: true; grant only the specific capabilities needed.'
    },
    {
      id: 'tls-public-ingress', name: 'TLS required for public ingress',
      severity: 'critical',
      check: function (s) { return !s.publicIngress || s.tlsEnabled === true; },
      remediation: 'Terminate TLS at the ingress (cert-manager) before exposing the service publicly.'
    },
    {
      id: 'no-secrets-in-env', name: 'No plaintext secrets in env vars',
      severity: 'critical',
      check: function (s) { return s.secretsInEnv !== true; },
      remediation: 'Mount secrets from a Secret / Key Vault (CSI driver), never as plaintext env values in Git.'
    },
    {
      id: 'read-only-rootfs', name: 'Read-only root filesystem',
      severity: 'medium',
      check: function (s) { return s.readOnlyRootFs === true; },
      remediation: 'Set securityContext.readOnlyRootFilesystem: true and mount emptyDir for writable paths.'
    },
    {
      id: 'network-policy', name: 'NetworkPolicy present (default-deny)',
      severity: 'high',
      check: function (s) { return s.networkPolicy === true; },
      remediation: 'Ship a default-deny NetworkPolicy with explicit allow rules per dependency.'
    },
    {
      id: 'probes-defined', name: 'Liveness and readiness probes defined',
      severity: 'high',
      check: function (s) {
        if (s.probes === true) return true;
        return !!(s.probes && s.probes.liveness && s.probes.readiness);
      },
      remediation: 'Define readinessProbe (traffic gating) and livenessProbe (deadlock recovery).'
    },
    {
      id: 'dedicated-service-account', name: 'Dedicated ServiceAccount (not default)',
      severity: 'low',
      check: function (s) {
        return !!s.serviceAccount && s.serviceAccount !== 'default';
      },
      remediation: 'Create a dedicated ServiceAccount with least-privilege RBAC / workload identity.'
    }
  ];
  var SEVERITY_WEIGHT = { critical: 5, high: 3, medium: 2, low: 1 };

  function kyvernoYamlFor(failed) {
    if (!failed.length) {
      return '# All policies pass — no Kyverno rules required.\n';
    }
    var lines = [
      'apiVersion: kyverno.io/v1',
      'kind: ClusterPolicy',
      'metadata:',
      '  name: aegisops-baseline',
      '  annotations:',
      '    policies.kyverno.io/title: AegisOps baseline (generated)',
      'spec:',
      '  validationFailureAction: Enforce',
      '  background: true',
      '  rules:'
    ];
    failed.forEach(function (r) {
      lines.push('    - name: ' + r.id);
      lines.push('      match:');
      lines.push('        any:');
      lines.push('          - resources:');
      lines.push('              kinds:');
      lines.push('                - Pod');
      lines.push('      validate:');
      lines.push('        message: "' + r.remediation.replace(/"/g, "'") + '"');
      lines.push('        pattern:');
      lines.push('          metadata:');
      lines.push('            labels:');
      lines.push('              aegisops.io/policy-' + r.id + ': "compliant"');
    });
    return lines.join('\n') + '\n';
  }

  function evaluatePolicy(spec) {
    spec = spec || {};
    var results = POLICY_RULES.map(function (rule) {
      var pass = false;
      try { pass = !!rule.check(spec); } catch (e) { pass = false; }
      return {
        id: rule.id,
        name: rule.name,
        severity: rule.severity,
        pass: pass,
        remediation: rule.remediation
      };
    });
    var totalWeight = 0, passWeight = 0, passed = 0;
    results.forEach(function (r) {
      var w = SEVERITY_WEIGHT[r.severity];
      totalWeight += w;
      if (r.pass) { passWeight += w; passed++; }
    });
    var failed = results.length - passed;
    var score = Math.round(passWeight / totalWeight * 100);
    var criticalFails = results.filter(function (r) {
      return !r.pass && r.severity === 'critical';
    }).length;

    var verdict;
    if (failed === 0) {
      verdict = 'Compliant — all ' + results.length + ' baseline policies pass. Ship it.';
    } else if (criticalFails > 0) {
      verdict = 'Blocked — ' + criticalFails + ' critical policy violation(s) must be fixed before deploy.';
    } else if (score >= 80) {
      verdict = 'Mostly compliant — fix the remaining ' + failed + ' finding(s) in the next change.';
    } else {
      verdict = 'Non-compliant — ' + failed + ' findings; harden the workload before production.';
    }

    return {
      results: results,
      score: score,
      passed: passed,
      failed: failed,
      verdict: verdict,
      kyvernoYaml: kyvernoYamlFor(results.filter(function (r) { return !r.pass; }))
    };
  }

  /* ------------------------------------------------------------------ */
  /* 6. Cloud cost comparison (Azure vs AWS)                             */
  /* ------------------------------------------------------------------ */

  // ESTIMATED unit prices (USD, on-demand, ~2026 list-price ballparks for a
  // typical region). For architecture comparison only — always re-price in
  // the Azure Pricing Calculator / AWS Pricing Calculator before budgeting.
  var PRICES = {
    azure: {
      aksControlPlaneMonthly: 73,      // AKS Standard tier uptime SLA
      vmPerVcpuMonthly: 28,            // e.g. D-series general purpose
      vmPerMemGbMonthly: 1.75,
      apimPerMillionRequests: 3.5,     // API Management consumption tier
      acrMonthly: 20,                  // Azure Container Registry Standard
      logAnalyticsPerGb: 2.76,         // ingestion
      egressPerGb: 0.087,
      diskPerGbMonthly: 0.05           // managed SSD
    },
    aws: {
      eksControlPlaneMonthly: 73,      // $0.10/hr
      ec2PerVcpuMonthly: 27,           // e.g. m5/m6i general purpose
      ec2PerMemGbMonthly: 1.6,
      albBaseMonthly: 18,              // ALB hourly charge
      albPerMillionRequests: 0.8,      // LCU approximation
      ecrPerGbMonthly: 0.1,
      cloudWatchPerGb: 0.5,            // log ingestion
      egressPerGb: 0.09,
      ebsPerGbMonthly: 0.08            // gp3
    }
  };

  function lineItem(item, detail, monthly) {
    return { item: item, detail: detail, monthly: round(monthly, 2) };
  }
  function sumItems(items) {
    return round(items.reduce(function (a, i) { return a + i.monthly; }, 0), 2);
  }

  function cloudCost(input) {
    input = input || {};
    var nodes = Math.max(1, Math.round(num(input.nodes, 3)));
    var nodeVcpu = Math.max(1, num(input.nodeVcpu, 4));
    var nodeMemGb = Math.max(1, num(input.nodeMemGb, 16));
    var requestsMillions = Math.max(0, num(input.requestsMillions, 50));
    var logGb = Math.max(0, num(input.logGb, 100));
    var egressGb = Math.max(0, num(input.egressGb, 500));
    var storageGb = Math.max(0, num(input.storageGb, 200));

    var az = PRICES.azure, aw = PRICES.aws;
    var azureNodeMonthly = nodeVcpu * az.vmPerVcpuMonthly +
      nodeMemGb * az.vmPerMemGbMonthly;
    var awsNodeMonthly = nodeVcpu * aw.ec2PerVcpuMonthly +
      nodeMemGb * aw.ec2PerMemGbMonthly;

    var azureItems = [
      lineItem('AKS control plane', 'Standard tier (uptime SLA)',
        az.aksControlPlaneMonthly),
      lineItem('VM node pool', nodes + ' nodes x ' + nodeVcpu + ' vCPU / ' +
        nodeMemGb + ' GB', nodes * azureNodeMonthly),
      lineItem('API Management', requestsMillions + 'M requests (consumption)',
        requestsMillions * az.apimPerMillionRequests),
      lineItem('Container Registry', 'ACR Standard', az.acrMonthly),
      lineItem('Log Analytics', logGb + ' GB ingestion',
        logGb * az.logAnalyticsPerGb),
      lineItem('Egress', egressGb + ' GB outbound', egressGb * az.egressPerGb),
      lineItem('Managed disks', storageGb + ' GB SSD',
        storageGb * az.diskPerGbMonthly)
    ];
    var awsItems = [
      lineItem('EKS control plane', '$0.10/hr', aw.eksControlPlaneMonthly),
      lineItem('EC2 node group', nodes + ' nodes x ' + nodeVcpu + ' vCPU / ' +
        nodeMemGb + ' GB', nodes * awsNodeMonthly),
      lineItem('Application Load Balancer', requestsMillions + 'M requests',
        aw.albBaseMonthly + requestsMillions * aw.albPerMillionRequests),
      lineItem('ECR', 'image storage', Math.min(storageGb, 100) * aw.ecrPerGbMonthly),
      lineItem('CloudWatch Logs', logGb + ' GB ingestion',
        logGb * aw.cloudWatchPerGb),
      lineItem('Egress', egressGb + ' GB outbound', egressGb * aw.egressPerGb),
      lineItem('EBS volumes', storageGb + ' GB gp3',
        storageGb * aw.ebsPerGbMonthly)
    ];

    var azureTotal = sumItems(azureItems);
    var awsTotal = sumItems(awsItems);
    var diff = round(Math.abs(azureTotal - awsTotal), 2);
    var cheaper = diff < 0.01 ? 'equal'
      : (azureTotal < awsTotal ? 'azure' : 'aws');

    return {
      azure: { lineItems: azureItems, total: azureTotal },
      aws: { lineItems: awsItems, total: awsTotal },
      cheaper: cheaper,
      monthlySaving: diff,
      annualSaving: round(diff * 12, 2),
      levers: [
        { name: 'Spot / preemptible nodes', savingPct: 60,
          note: 'Run stateless replicas on Spot (AWS) / Spot VMSS (Azure) node pools; keep 1 on-demand pool for system pods. Saves up to ~60% of node cost.' },
        { name: 'Reserved / Savings Plans (1yr)', savingPct: 30,
          note: 'Commit baseline node capacity for 1 year (Azure Reservations / AWS Savings Plans) for ~30% off compute.' },
        { name: 'Right-sizing + HPA/KEDA', savingPct: 20,
          note: 'Right-size requests from usage data and scale to zero off-peak; typically 15-25% of compute.' },
        { name: 'Log tiering & sampling', savingPct: 40,
          note: 'Send debug logs to cheap archive tier, sample health-check logs; cuts log ingestion cost sharply.' },
        { name: 'Egress via CDN / private endpoints', savingPct: 25,
          note: 'Cache static/API responses at the edge and keep service-to-service traffic private to reduce egress GB.' }
      ],
      disclaimer: 'Estimates only, using the documented PRICES constants ' +
        '(on-demand list-price ballparks, single region, before discounts/tax). ' +
        'Re-price in the Azure Pricing Calculator / AWS Pricing Calculator before budgeting.'
    };
  }

  /* ------------------------------------------------------------------ */
  /* 7. Incident commander                                               */
  /* ------------------------------------------------------------------ */

  var ROOT_CAUSES = {
    'db-connection-pool': {
      label: 'Database connection pool exhaustion',
      symptomAlerts: ['DBConnectionPoolSaturated', 'DBQueryLatencyHigh', 'ConnectionWaitQueueFull'],
      services: ['orders', 'payments', 'inventory'],
      evidence: [
        'Active DB connections pinned at pool max (100/100) on orders and payments',
        'Connection wait queue depth growing while DB CPU stays under 40%',
        'No recent deploy; traffic spike preceded the first alert by 4 minutes'
      ],
      mitigation: 'Raise pool size, kill idle-in-transaction sessions, enable queue buffering for writes'
    },
    'bad-deploy': {
      label: 'Bad deploy (regression in latest release)',
      symptomAlerts: ['ErrorRateSpike', 'CrashLoopBackOff', 'ReadinessProbeFailing'],
      services: ['orders', 'api-gateway'],
      evidence: [
        'Error rate stepped up within 2 minutes of the rollout completing',
        'New pods crash-looping on a missing config key; old ReplicaSet was healthy',
        'Canary analysis was skipped for this release'
      ],
      mitigation: 'Roll back to the previous ReplicaSet / Argo CD revision and re-enable canary analysis'
    },
    'cert-expiry': {
      label: 'TLS certificate expiry',
      symptomAlerts: ['TLSCertExpired', 'TLSHandshakeFailures', 'Ingress5xxSpike'],
      services: ['api-gateway', 'auth'],
      evidence: [
        'Ingress TLS certificate notAfter timestamp is in the past',
        'Handshake failures from external clients; internal mTLS unaffected',
        'cert-manager renewal failed 3 days ago (DNS-01 challenge error) and nobody was paged'
      ],
      mitigation: 'Force cert-manager renewal / reissue the certificate and reload the ingress'
    },
    'node-pressure': {
      label: 'Node pressure (CPU/memory saturation)',
      symptomAlerts: ['NodeMemoryPressure', 'PodEvictions', 'CPUThrottlingHigh'],
      services: ['search', 'worker', 'orders'],
      evidence: [
        'Two nodes above 92% memory; kubelet evicting best-effort pods',
        'CPU throttling >30% on search pods co-located with a batch job',
        'Cluster autoscaler at max nodes — quota limit reached'
      ],
      mitigation: 'Cordon/drain hot nodes, scale the node pool, evict the batch job to its own pool'
    },
    'dependency-outage': {
      label: 'Third-party dependency outage',
      symptomAlerts: ['UpstreamDependencyDown', 'CircuitBreakerOpen', 'ExternalAPILatencyHigh'],
      services: ['payments', 'notifications', 'orders'],
      evidence: [
        'Payment provider status page confirms a regional outage',
        'Circuit breaker to the provider open on all payments pods',
        'Internal services healthy; failures correlate 1:1 with provider calls'
      ],
      mitigation: 'Fail over to the secondary provider / queue payments for retry and post a status update'
    }
  };
  var GENERIC_ALERTS = [
    'HighErrorRate', 'LatencyP99High', 'SLOBurnRateFast', 'PodRestartsHigh',
    'QueueDepthGrowing', 'CPUUtilizationHigh', 'MemoryUtilizationHigh',
    'HTTP5xxSpike', 'RetryStormSuspected', 'SaturationWarning'
  ];
  var SEVERITY_RANK = { critical: 3, warning: 2, info: 1 };

  function incidentCommander(input) {
    input = input || {};
    var rootCause = input.rootCause || 'db-connection-pool';
    var profile = ROOT_CAUSES[rootCause];
    if (!profile) {
      throw new RangeError('Unknown rootCause "' + rootCause +
        '". Valid causes: ' + Object.keys(ROOT_CAUSES).join(', '));
    }
    var rand = prng(hashStr('incident:' + rootCause));

    // Alert storm: cause-specific alerts first, then generic downstream
    // noise across the topology, with deliberate duplicates (same
    // name+service+severity => same fingerprint) for dedupe to collapse.
    var alerts = [];
    function pushAlert(name, service, severity, startsAtMin) {
      alerts.push({
        name: name,
        service: service,
        severity: severity,
        startsAtMin: round(startsAtMin, 1),
        fingerprint: hashStr(name + '|' + service + '|' + severity)
          .toString(16).padStart(8, '0')
      });
    }

    profile.symptomAlerts.forEach(function (name, i) {
      profile.services.forEach(function (svc, j) {
        pushAlert(name, svc, i === 0 ? 'critical' : 'warning',
          i * 1.5 + j * 0.7 + rand() * 0.5);
      });
    });
    var genericCount = 18 + Math.floor(rand() * 8);
    for (var i = 0; i < genericCount; i++) {
      var svc = SERVICES[Math.floor(rand() * SERVICES.length)].name;
      var name = GENERIC_ALERTS[Math.floor(rand() * GENERIC_ALERTS.length)];
      var sev = rand() < 0.3 ? 'critical' : (rand() < 0.7 ? 'warning' : 'info');
      pushAlert(name, svc, sev, 1 + rand() * 14);
    }
    // Duplicates: re-fire a few early alerts (Alertmanager would group these).
    var dupCount = 5 + Math.floor(rand() * 4);
    for (var d = 0; d < dupCount; d++) {
      var src = alerts[Math.floor(rand() * Math.min(9, alerts.length))];
      pushAlert(src.name, src.service, src.severity,
        src.startsAtMin + 2 + rand() * 5);
    }
    alerts.sort(function (a, b) { return a.startsAtMin - b.startsAtMin; });

    var uniqueFingerprints = {};
    alerts.forEach(function (a) { uniqueFingerprints[a.fingerprint] = true; });
    var dedupedCount = alerts.length - Object.keys(uniqueFingerprints).length;

    var groupMap = {};
    alerts.forEach(function (a) {
      if (!groupMap[a.name]) {
        groupMap[a.name] = { key: a.name, count: 0, services: {}, severity: 'info' };
      }
      var g = groupMap[a.name];
      g.count++;
      g.services[a.service] = true;
      if (SEVERITY_RANK[a.severity] > SEVERITY_RANK[g.severity]) {
        g.severity = a.severity;
      }
    });
    var groups = Object.keys(groupMap).map(function (k) {
      var g = groupMap[k];
      return {
        key: g.key, count: g.count,
        services: Object.keys(g.services).sort(),
        severity: g.severity
      };
    }).sort(function (a, b) { return b.count - a.count || a.key.localeCompare(b.key); });

    // Ranked hypotheses: the true cause on top with its evidence, the rest
    // as ruled-out alternatives with deterministic lower confidence.
    var rootCauses = Object.keys(ROOT_CAUSES).map(function (cause) {
      if (cause === rootCause) {
        return {
          cause: cause,
          confidence: round(0.86 + rand() * 0.08, 2),
          evidence: profile.evidence.slice()
        };
      }
      return {
        cause: cause,
        confidence: round(0.05 + rand() * 0.25, 2),
        evidence: ['Checked and ruled out: signals do not match ' +
          ROOT_CAUSES[cause].label.toLowerCase() + ' pattern']
      };
    }).sort(function (a, b) { return b.confidence - a.confidence; });

    var timeline = [
      { tMin: 0, event: 'First alert fires (' + profile.symptomAlerts[0] + ' on ' + profile.services[0] + ')' },
      { tMin: 2, event: 'On-call paged; SLO fast-burn alert confirms user impact' },
      { tMin: 5, event: 'Incident declared; incident commander assigned, comms channel opened' },
      { tMin: 10, event: 'Root-cause hypothesis: ' + profile.label },
      { tMin: 18, event: 'Mitigation applied: ' + profile.mitigation },
      { tMin: 30, event: 'Error rate recovering; circuit breakers half-open, queues draining' },
      { tMin: 45, event: 'All alerts resolved; monitoring period before closing the incident' }
    ];

    var escalation = [
      { afterMin: 0, who: 'Primary on-call (platform)', channel: 'PagerDuty page' },
      { afterMin: 10, who: 'Secondary on-call + service owner', channel: 'PagerDuty escalation + Slack #incidents' },
      { afterMin: 20, who: 'Engineering manager', channel: 'Phone call + Slack #incidents' },
      { afterMin: 40, who: 'VP Engineering / duty director', channel: 'Phone call + status page update' }
    ];

    var postmortemMd = [
      '# Postmortem — ' + profile.label,
      '',
      '## Summary',
      'An incident caused by ' + profile.label.toLowerCase() +
        ' degraded ' + profile.services.join(', ') +
        '. ' + alerts.length + ' alerts fired (' + dedupedCount +
        ' duplicates collapsed by fingerprint dedupe into ' + groups.length +
        ' groups). Mitigation restored service in ~45 minutes.',
      '',
      '## Impact',
      '- User-facing errors and latency on: ' + profile.services.join(', '),
      '- Duration: ~45 minutes from first alert to resolution (T+0 to T+45m)',
      '- Error budget: consumed during the incident window; see SLO dashboard for exact burn',
      '',
      '## Timeline',
      timeline.map(function (t) {
        return '- T+' + t.tMin + 'm — ' + t.event;
      }).join('\n'),
      '',
      '## Root cause',
      profile.label + '. Evidence:',
      profile.evidence.map(function (e) { return '- ' + e; }).join('\n'),
      '',
      '## What went well / poorly',
      '- Went well: alerting detected impact within 2 minutes; runbook mitigation worked.',
      '- Went poorly: alert storm (' + alerts.length + ' alerts) slowed triage; earlier warning signals were not paged on.',
      '',
      '## Action items',
      '- [ ] Add/adjust alert for the earliest warning signal (owner: platform, due: 1 week)',
      '- [ ] Automate the mitigation step: ' + profile.mitigation + ' (owner: service team, due: 2 weeks)',
      '- [ ] Add a chaos game-day scenario reproducing this failure (owner: SRE, due: 1 month)',
      '- [ ] Review escalation policy and alert grouping to cut storm noise (owner: platform, due: 2 weeks)',
      '',
      '---',
      'Generated with AegisOps SRE Command Center by Subhasis Nanda — https://github.com/Subhasis0007',
      ''
    ].join('\n');

    return {
      alerts: alerts,
      groups: groups,
      dedupedCount: dedupedCount,
      rootCauses: rootCauses,
      timeline: timeline,
      escalation: escalation,
      postmortemMd: postmortemMd
    };
  }

  /* ------------------------------------------------------------------ */
  /* Export                                                              */
  /* ------------------------------------------------------------------ */

  var api = {
    SERVICES: SERVICES,
    FAULTS: FAULTS,
    PRICES: PRICES,
    ROOT_CAUSES: ROOT_CAUSES,
    simulateTopology: simulateTopology,
    chaosExperiment: chaosExperiment,
    hpaSimulate: hpaSimulate,
    gitopsState: gitopsState,
    gitopsDiff: gitopsDiff,
    argocdApplicationYaml: argocdApplicationYaml,
    evaluatePolicy: evaluatePolicy,
    cloudCost: cloudCost,
    incidentCommander: incidentCommander
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.AegisPlatform = api;
})(typeof window !== 'undefined' ? window : globalThis);
