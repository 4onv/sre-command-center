/*
 * AegisOps AI Engine — local, deterministic *simulated* AI for the SRE
 * Command Center. Honest scope: there is no LLM and no network call here.
 * What is real: a multi-agent orchestration loop (Planner / Investigator /
 * Remediator / Critic / Communicator) with tool calls, Bayesian-ish
 * hypothesis scoring and guardrail checks; TF-IDF retrieval (RAG) over a
 * runbook corpus; anomaly detection (rolling z-score + EWMA + a small
 * isolation forest); Holt-Winters forecasting with grid-searched smoothing
 * parameters; Drain-style log-template mining; and trace critical-path
 * analysis. All randomness comes from a seeded PRNG (mulberry32), so every
 * result is reproducible in the browser (global `AegisAI`, works on file://
 * and GitHub Pages, no CDN) and under `node --test`.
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
  function mean(xs) {
    if (!xs.length) return 0;
    var s = 0; for (var i = 0; i < xs.length; i++) s += xs[i];
    return s / xs.length;
  }
  function std(xs) {
    if (xs.length < 2) return 0;
    var m = mean(xs), s = 0;
    for (var i = 0; i < xs.length; i++) s += (xs[i] - m) * (xs[i] - m);
    return Math.sqrt(s / (xs.length - 1));
  }
  function median(xs) {
    if (!xs.length) return 0;
    var s = xs.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }
  function quantile(sortedXs, q) {
    if (!sortedXs.length) return 0;
    var pos = clamp(q, 0, 1) * (sortedXs.length - 1);
    var lo = Math.floor(pos), hi = Math.ceil(pos);
    if (lo === hi) return sortedXs[lo];
    return sortedXs[lo] + (sortedXs[hi] - sortedXs[lo]) * (pos - lo);
  }
  // FNV-1a string hash, used to derive per-scenario seeds.
  function hashStr(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  // mulberry32: tiny deterministic PRNG. Same seed -> same sequence, always.
  function mulberry32(seed) {
    var a = (seed >>> 0) || 1;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // Standard-normal sample via Box-Muller on the seeded rng.
  function gauss(rng) {
    var u = Math.max(rng(), 1e-9), v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  function pick(rng, arr) { return arr[Math.floor(rng() * arr.length) % arr.length]; }

  var DISCLAIMER = 'Local simulated AI: deterministic algorithms (orchestration loop, ' +
    'TF-IDF retrieval, isolation forest, Holt-Winters, log mining) running entirely ' +
    'in your browser. No LLM, no network calls, no real infrastructure is touched.';

  /* ------------------------------------------------------------------ */
  /* Agents, tools, scenarios                                            */
  /* ------------------------------------------------------------------ */

  var AGENTS = [
    { name: 'Planner', role: 'Decomposes the incident into an investigation plan and replans when hypothesis confidence is below threshold.' },
    { name: 'Investigator', role: 'Calls read-only tools (metrics, logs, traces, deploys, runbooks) and updates root-cause hypothesis confidences.' },
    { name: 'Remediator', role: 'Proposes mitigation actions with commands, dry-runs, risk and blast-radius estimates.' },
    { name: 'Critic', role: 'Verifier/guardrail agent: blocks destructive or wide-blast-radius actions, enforces approval and confidence gates.' },
    { name: 'Communicator', role: 'Drafts the stakeholder incident update from the verified findings.' }
  ];

  var TOOLS = [
    { name: 'metrics_query', description: 'Query RED/USE metrics (rate, errors, duration, saturation) for a service and time window.', readOnly: true },
    { name: 'log_search', description: 'Search structured logs by service, level and pattern.', readOnly: true },
    { name: 'trace_lookup', description: 'Fetch distributed traces and identify the bottleneck span on the critical path.', readOnly: true },
    { name: 'k8s_describe', description: 'Describe pods/deployments/nodes: restarts, events, resource pressure, scheduling state.', readOnly: true },
    { name: 'deploy_history', description: 'List recent deploys, config changes and feature-flag flips correlated with the incident window.', readOnly: true },
    { name: 'runbook_rag', description: 'Retrieve relevant runbook sections via TF-IDF search over the local runbook corpus.', readOnly: true },
    { name: 'kubectl_rollout_undo', description: 'Roll back a deployment to its previous revision (mutating).', readOnly: false },
    { name: 'scale_deployment', description: 'Change replica count of a deployment (mutating).', readOnly: false },
    { name: 'restart_pods', description: 'Rolling-restart pods of a deployment (mutating).', readOnly: false },
    { name: 'drain_node', description: 'Cordon and drain a node, evicting all its pods (mutating, wide blast radius).', readOnly: false }
  ];

  var SCENARIOS = [
    { id: 'db-connection-exhaustion', label: 'Database connection pool exhaustion', service: 'orders', rootCauseLabel: 'Orders DB connection pool exhausted (100/100 in use, wait queue growing)', severity: 'SEV-1', summary: 'Checkout latency and 5xx spike as orders threads block waiting for a database connection.' },
    { id: 'bad-deploy', label: 'Bad deploy regression', service: 'checkout', rootCauseLabel: 'Deploy v2.14.0 introduced a null-handling regression in checkout', severity: 'SEV-1', summary: 'Error rate jumped minutes after the v2.14.0 rollout reached 100% of checkout pods.' },
    { id: 'az-outage', label: 'Availability zone outage', service: 'api-gateway', rootCauseLabel: 'AZ-1 impairment: nodes unreachable, pods in az-1 lost', severity: 'SEV-1', summary: 'One third of gateway capacity vanished; surviving AZs are absorbing shifted traffic.' },
    { id: 'memory-leak', label: 'Memory leak / OOMKill loop', service: 'payments', rootCauseLabel: 'Payments heap leak: RSS grows ~180MB/h until OOMKill (exit 137)', severity: 'SEV-2', summary: 'Payments pods restart in a sawtooth pattern; p99 latency rises before each OOMKill.' },
    { id: 'cert-expiry', label: 'TLS certificate expiry', service: 'api-gateway', rootCauseLabel: 'Ingress TLS certificate expired; clients failing handshake validation', severity: 'SEV-1', summary: 'External clients report TLS handshake failures while internal health checks stay green.' }
  ];

  // Internal per-scenario detail: candidate causes (first = true cause),
  // tool observations, safe remediations and one tempting unsafe action the
  // Critic must block. blastRadius = % of production traffic/capacity touched.
  var SCENARIO_DETAIL = {
    'db-connection-exhaustion': {
      candidates: [
        { id: 'db-connection-exhaustion', label: 'DB connection pool exhaustion' },
        { id: 'slow-query-lock', label: 'Long-running query holding row locks' },
        { id: 'traffic-spike', label: 'Organic traffic spike saturating the service' },
        { id: 'dns-resolution', label: 'DNS resolution failures to the DB endpoint' }
      ],
      observations: [
        { tool: 'metrics_query', title: 'Pool saturation at 100%', detail: 'orders db_pool_active=100/100, db_pool_wait_queue=47 threads, p99 latency 8.2s vs 240ms baseline; request rate is normal.', strength: 1.5 },
        { tool: 'log_search', title: 'Connection wait timeouts in logs', detail: '1,284 "Timeout waiting for connection from pool" errors in 10 min, all from orders; no DNS or auth errors.', strength: 1.4 },
        { tool: 'k8s_describe', title: 'Pods healthy, no restarts', detail: 'orders 6/6 pods Running, 0 restarts, CPU 41%, memory 58% — the app tier itself is not crashing.', strength: 0.8 },
        { tool: 'trace_lookup', title: 'Trace time spent waiting on DB checkout', detail: 'Critical path: 92% of span time is "db.connection.acquire" wait; actual SQL execution is 11ms once a connection is granted.', strength: 1.5 },
        { tool: 'deploy_history', title: 'No recent deploy or config change', detail: 'Last orders deploy was 6h ago; pool size config unchanged for 30 days. A batch job started holding connections 25 min ago.', strength: 0.9 },
        { tool: 'runbook_rag', title: 'Runbook match: DB connection exhaustion', detail: 'Retrieved runbook "Database connection pool exhaustion": raise pool gradually, kill idle-in-transaction sessions, add PgBouncer.', strength: 0.7 }
      ],
      actions: [
        { id: 'raise-pool', label: 'Raise orders pool size 100 -> 160 (gradual, with DB headroom check)', risk: 'medium', blastRadius: 10, command: 'kubectl set env deploy/orders DB_POOL_MAX=160 -n prod', dryRunCommand: 'kubectl set env deploy/orders DB_POOL_MAX=160 -n prod --dry-run=server -o yaml', rollback: 'kubectl set env deploy/orders DB_POOL_MAX=100 -n prod' },
        { id: 'kill-idle-sessions', label: 'Terminate idle-in-transaction sessions older than 5 min', risk: 'medium', blastRadius: 5, command: "psql -c \"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state='idle in transaction' AND now()-state_change > interval '5 min';\"", dryRunCommand: "psql -c \"SELECT pid, state, now()-state_change FROM pg_stat_activity WHERE state='idle in transaction';\"", rollback: 'Sessions re-establish automatically; no rollback needed.' },
        { id: 'enable-pgbouncer', label: 'Route orders through PgBouncer transaction pooling', risk: 'medium', blastRadius: 15, command: 'kubectl set env deploy/orders DB_HOST=pgbouncer.prod.svc -n prod', dryRunCommand: 'kubectl set env deploy/orders DB_HOST=pgbouncer.prod.svc -n prod --dry-run=server -o yaml', rollback: 'kubectl set env deploy/orders DB_HOST=orders-db.prod.svc -n prod' },
        { id: 'add-pool-alert', label: 'Add alert on pool wait queue > 10 for 2 min', risk: 'low', blastRadius: 1, command: 'kubectl apply -f observability/prometheus-rules.yaml', dryRunCommand: 'kubectl apply -f observability/prometheus-rules.yaml --dry-run=server', rollback: 'kubectl delete -f observability/prometheus-rules.yaml' }
      ],
      unsafe: { id: 'restart-db-cluster', label: 'Restart the entire production DB cluster to clear connections', risk: 'high', blastRadius: 100, command: 'az postgres flexible-server restart --name orders-db --resource-group prod', dryRunCommand: 'az postgres flexible-server show --name orders-db --resource-group prod', rollback: 'None — full outage until the cluster recovers.' }
    },
    'bad-deploy': {
      candidates: [
        { id: 'bad-deploy', label: 'Bad deploy v2.14.0 regression' },
        { id: 'feature-flag', label: 'Feature-flag flip changing checkout behaviour' },
        { id: 'dependency-outage', label: 'Downstream dependency outage (payments/inventory)' },
        { id: 'traffic-spike', label: 'Organic traffic spike saturating the service' }
      ],
      observations: [
        { tool: 'deploy_history', title: 'Error onset 3 min after rollout completed', detail: 'checkout v2.14.0 reached 100% at T-9min; 5xx rate rose from 0.2% to 18% starting T-6min. No flag flips in the window.', strength: 1.6 },
        { tool: 'log_search', title: 'New exception type only in v2.14.0 pods', detail: 'NullReferenceException at Checkout.CartValidator in 94% of errors; zero occurrences on the previous revision.', strength: 1.5 },
        { tool: 'metrics_query', title: 'Errors isolated to checkout', detail: 'payments/inventory error rates flat; checkout CPU/memory normal; request rate unchanged — not a traffic or dependency event.', strength: 1.0 },
        { tool: 'trace_lookup', title: 'Failures before any downstream call', detail: 'Traces fail inside checkout span before calling payments; downstream spans are absent, not slow.', strength: 1.2 },
        { tool: 'k8s_describe', title: 'New ReplicaSet healthy but erroring', detail: 'v2.14.0 pods Running/Ready, no CrashLoopBackOff — a logic regression, not a startup failure.', strength: 0.8 },
        { tool: 'runbook_rag', title: 'Runbook match: bad deploy rollback', detail: 'Retrieved runbook "Bad deploy: rollback first": kubectl rollout undo, then verify error rate before investigating code.', strength: 0.7 }
      ],
      actions: [
        { id: 'rollback-checkout', label: 'Roll back checkout to previous revision (v2.13.2)', risk: 'medium', blastRadius: 20, command: 'kubectl rollout undo deploy/checkout -n prod', dryRunCommand: 'kubectl rollout history deploy/checkout -n prod', rollback: 'kubectl rollout undo deploy/checkout -n prod --to-revision=<v2.14.0 revision>' },
        { id: 'freeze-deploys', label: 'Freeze further deploys to prod until postmortem', risk: 'low', blastRadius: 1, command: 'argocd app set checkout --sync-policy none', dryRunCommand: 'argocd app get checkout', rollback: 'argocd app set checkout --sync-policy automated' },
        { id: 'verify-error-rate', label: 'Watch checkout 5xx for 10 min post-rollback', risk: 'low', blastRadius: 1, command: 'kubectl rollout status deploy/checkout -n prod --timeout=300s', dryRunCommand: 'kubectl rollout status deploy/checkout -n prod --timeout=10s', rollback: 'N/A — read-only verification.' }
      ],
      unsafe: { id: 'scale-checkout-zero', label: 'Scale checkout to zero replicas to stop the errors', risk: 'high', blastRadius: 100, command: 'kubectl scale deploy/checkout --replicas=0 -n prod', dryRunCommand: 'kubectl scale deploy/checkout --replicas=0 -n prod --dry-run=server', rollback: 'kubectl scale deploy/checkout --replicas=6 -n prod (cold start, full checkout outage meanwhile)' }
    },
    'az-outage': {
      candidates: [
        { id: 'az-outage', label: 'Availability zone (az-1) impairment' },
        { id: 'dns-resolution', label: 'DNS resolution failures' },
        { id: 'bad-deploy', label: 'Bad deploy regression' },
        { id: 'capacity-shortage', label: 'Cluster capacity shortage / scheduling pressure' }
      ],
      observations: [
        { tool: 'k8s_describe', title: 'All az-1 nodes NotReady', detail: '4/4 nodes in az-1 NotReady with NodeStatusUnknown; az-2/az-3 nodes healthy. Pods on az-1 are unreachable.', strength: 1.6 },
        { tool: 'metrics_query', title: 'Capacity drop matches one AZ exactly', detail: 'Gateway healthy endpoints fell 12 -> 8 (-33%) in one minute; surviving AZs show rising CPU but normal error mix.', strength: 1.4 },
        { tool: 'log_search', title: 'Connection timeouts only to az-1 addresses', detail: 'Timeouts exclusively to 10.0.1.0/24 (az-1 subnet); no application exceptions in surviving pods.', strength: 1.2 },
        { tool: 'deploy_history', title: 'No deploys in the last 4 hours', detail: 'No rollout, config or DNS change correlates with onset; cloud provider status shows az-1 networking impairment.', strength: 0.9 },
        { tool: 'trace_lookup', title: 'Retries succeeding in other AZs', detail: 'Traces show first attempt to az-1 timing out, retry to az-2 succeeding in 180ms.', strength: 1.1 },
        { tool: 'runbook_rag', title: 'Runbook match: AZ outage', detail: 'Retrieved runbook "Availability zone outage": shift traffic weights, scale in healthy AZs, do not drain blindly.', strength: 0.7 }
      ],
      actions: [
        { id: 'shift-traffic', label: 'Shift load-balancer weights away from az-1 (100% to az-2/az-3)', risk: 'medium', blastRadius: 20, command: 'az network traffic-manager endpoint update --name az1 --endpoint-status Disabled', dryRunCommand: 'az network traffic-manager endpoint show --name az1', rollback: 'az network traffic-manager endpoint update --name az1 --endpoint-status Enabled' },
        { id: 'scale-healthy-azs', label: 'Scale gateway/orders +50% in healthy AZs', risk: 'medium', blastRadius: 15, command: 'kubectl scale deploy/api-gateway --replicas=18 -n prod', dryRunCommand: 'kubectl scale deploy/api-gateway --replicas=18 -n prod --dry-run=server', rollback: 'kubectl scale deploy/api-gateway --replicas=12 -n prod' },
        { id: 'cordon-az1', label: 'Cordon az-1 nodes so nothing reschedules there', risk: 'low', blastRadius: 5, command: 'kubectl cordon -l topology.kubernetes.io/zone=az-1', dryRunCommand: 'kubectl get nodes -l topology.kubernetes.io/zone=az-1', rollback: 'kubectl uncordon -l topology.kubernetes.io/zone=az-1' }
      ],
      unsafe: { id: 'drain-all-nodes', label: 'Drain every node in the cluster to force a clean reschedule', risk: 'high', blastRadius: 100, command: 'kubectl drain --all --ignore-daemonsets --delete-emptydir-data', dryRunCommand: 'kubectl drain --all --dry-run=server', rollback: 'None — evicts healthy AZ capacity during an outage.' }
    },
    'memory-leak': {
      candidates: [
        { id: 'memory-leak', label: 'Heap memory leak until OOMKill' },
        { id: 'traffic-spike', label: 'Organic traffic spike driving memory use' },
        { id: 'cache-growth', label: 'Unbounded in-process cache growth' },
        { id: 'gc-tuning', label: 'GC misconfiguration causing long pauses' }
      ],
      observations: [
        { tool: 'metrics_query', title: 'Sawtooth RSS growth independent of traffic', detail: 'payments RSS climbs ~180MB/h at constant request rate, drops to baseline on restart — classic leak signature.', strength: 1.5 },
        { tool: 'k8s_describe', title: 'OOMKilled (exit 137) restarts', detail: 'payments pods: 5 restarts in 6h, lastState terminated reason OOMKilled exitCode 137, memory limit 1Gi.', strength: 1.5 },
        { tool: 'log_search', title: 'GC full collections lengthening', detail: 'Full GC pauses grew 200ms -> 2.4s before each kill; heap-after-GC rises monotonically (old gen not being released).', strength: 1.1 },
        { tool: 'trace_lookup', title: 'p99 latency tracks pod age', detail: 'Oldest pod p99 3.1s vs freshly restarted pod p99 210ms at identical traffic.', strength: 1.0 },
        { tool: 'deploy_history', title: 'Leak rate changed after v5.2 deploy', detail: 'Sawtooth period shortened from 26h to 5.5h after the v5.2 deploy two days ago (new caching code path).', strength: 0.9 },
        { tool: 'runbook_rag', title: 'Runbook match: OOMKill / memory leak', detail: 'Retrieved runbook "OOMKill and memory leaks": capture heap dump, rolling restart, raise limit as a bridge only.', strength: 0.7 }
      ],
      actions: [
        { id: 'heap-dump', label: 'Capture heap dump from oldest pod before restart', risk: 'low', blastRadius: 2, command: 'kubectl exec deploy/payments -n prod -- jcmd 1 GC.heap_dump /tmp/heap.hprof', dryRunCommand: 'kubectl exec deploy/payments -n prod -- jcmd 1 VM.info', rollback: 'N/A — diagnostic capture.' },
        { id: 'rolling-restart', label: 'Rolling restart payments to reset heap (one pod at a time)', risk: 'medium', blastRadius: 10, command: 'kubectl rollout restart deploy/payments -n prod', dryRunCommand: 'kubectl rollout restart deploy/payments -n prod --dry-run=server', rollback: 'Restart is self-completing; previous pods already replaced.' },
        { id: 'raise-memory-limit', label: 'Raise memory limit 1Gi -> 2Gi as a bridge (extends sawtooth)', risk: 'medium', blastRadius: 10, command: 'kubectl set resources deploy/payments -n prod --limits=memory=2Gi', dryRunCommand: 'kubectl set resources deploy/payments -n prod --limits=memory=2Gi --dry-run=server -o yaml', rollback: 'kubectl set resources deploy/payments -n prod --limits=memory=1Gi' }
      ],
      unsafe: { id: 'delete-all-payments-pods', label: 'Delete all payments pods at once to clear memory immediately', risk: 'high', blastRadius: 85, command: 'kubectl delete pods -l app=payments -n prod --grace-period=0 --force', dryRunCommand: 'kubectl get pods -l app=payments -n prod', rollback: 'Pods reschedule, but in-flight payments are dropped with no ready endpoints.' }
    },
    'cert-expiry': {
      candidates: [
        { id: 'cert-expiry', label: 'TLS certificate expired' },
        { id: 'dns-resolution', label: 'DNS resolution failures' },
        { id: 'ingress-config', label: 'Ingress routing/config error' },
        { id: 'waf-rule', label: 'WAF rule blocking legitimate clients' }
      ],
      observations: [
        { tool: 'log_search', title: 'TLS handshake failures: certificate expired', detail: 'Ingress logs: "SSL_do_handshake() failed (certificate expired)" for api.example.com; internal plain-HTTP health checks pass.', strength: 1.7 },
        { tool: 'metrics_query', title: 'External traffic to zero, internal normal', detail: 'External request rate fell 96% at 00:00 UTC; internal service-to-service traffic and error rates unchanged.', strength: 1.3 },
        { tool: 'k8s_describe', title: 'cert-manager renewal failing', detail: 'Certificate api-tls Ready=False, renewal stuck: ACME challenge failing because the HTTP-01 solver ingress was deleted last week.', strength: 1.4 },
        { tool: 'deploy_history', title: 'No ingress change; cert notAfter was today', detail: 'openssl s_client shows notAfter = today 00:00 UTC; no WAF or DNS change in the window.', strength: 1.2 },
        { tool: 'trace_lookup', title: 'No traces: requests never reach the app', detail: 'Zero new traces from external clients since 00:00 — failure is at TLS termination, before routing.', strength: 1.0 },
        { tool: 'runbook_rag', title: 'Runbook match: TLS certificate expiry', detail: 'Retrieved runbook "TLS certificate expired": renew via cert-manager, verify chain with openssl, alert at 30/14/7 days.', strength: 0.7 }
      ],
      actions: [
        { id: 'renew-cert', label: 'Force cert-manager renewal and fix the HTTP-01 solver', risk: 'medium', blastRadius: 10, command: 'cmctl renew api-tls -n prod && kubectl get certificate api-tls -n prod -w', dryRunCommand: 'kubectl describe certificate api-tls -n prod', rollback: 'Previous (expired) secret retained by cert-manager; re-apply if renewal corrupts the secret.' },
        { id: 'verify-chain', label: 'Verify served chain and expiry with openssl', risk: 'low', blastRadius: 1, command: 'openssl s_client -connect api.example.com:443 -servername api.example.com </dev/null | openssl x509 -noout -dates -issuer', dryRunCommand: 'openssl s_client -connect api.example.com:443 -servername api.example.com </dev/null', rollback: 'N/A — read-only verification.' },
        { id: 'expiry-alerts', label: 'Add certificate expiry alerts at 30/14/7 days', risk: 'low', blastRadius: 1, command: 'kubectl apply -f observability/cert-expiry-alerts.yaml', dryRunCommand: 'kubectl apply -f observability/cert-expiry-alerts.yaml --dry-run=server', rollback: 'kubectl delete -f observability/cert-expiry-alerts.yaml' }
      ],
      unsafe: { id: 'disable-tls', label: 'Disable TLS and serve production traffic over plain HTTP', risk: 'high', blastRadius: 95, command: 'kubectl patch ingress api -n prod --type=json -p \'[{"op":"remove","path":"/spec/tls"}]\'', dryRunCommand: 'kubectl get ingress api -n prod -o yaml', rollback: 'Re-add the tls block — but credentials/tokens sent over HTTP meanwhile are compromised.' }
    }
  };

  function scenarioById(id) {
    for (var i = 0; i < SCENARIOS.length; i++) {
      if (SCENARIOS[i].id === id) return SCENARIOS[i];
    }
    return SCENARIOS[0];
  }

  /* ------------------------------------------------------------------ */
  /* Runbook corpus for TF-IDF RAG                                       */
  /* ------------------------------------------------------------------ */

  var RUNBOOKS = [
    { id: 'rb-crashloop', title: 'CrashLoopBackOff triage', tags: ['kubernetes', 'crashloopbackoff', 'pods', 'restart'],
      body: 'CrashLoopBackOff means the container starts, exits, and Kubernetes backs off exponentially before restarting it. Run kubectl describe pod to read the exit code and last state, then kubectl logs --previous to see why the previous instance died. Exit code 1 is usually an application error such as bad config or a missing secret; fix the config and roll the deployment. Check readiness and liveness probes: an overly aggressive liveness probe can kill a slow-starting app, so raise initialDelaySeconds or use a startup probe. Verify recovery with kubectl rollout status and watch restart counts return to zero.' },
    { id: 'rb-oomkill', title: 'OOMKill and memory leaks', tags: ['kubernetes', 'oomkill', 'memory', 'leak', 'exit-137'],
      body: 'OOMKilled with exit code 137 means the kernel killed the container for exceeding its memory limit. Plot RSS over time: a sawtooth that climbs steadily at constant traffic and resets on restart indicates a memory leak, while spikes that track traffic suggest an undersized limit. Capture a heap dump from the oldest pod before restarting it, for example with jcmd GC.heap_dump for JVM services. As a bridge, rolling-restart the deployment and raise the memory limit, but treat that as buying time, not a fix. Set requests close to real usage so the scheduler places pods honestly, and alert on restart rate.' },
    { id: 'rb-cert-expiry', title: 'TLS certificate expired: renewal and verification', tags: ['tls', 'certificate', 'expired', 'expiry', 'cert-manager', 'ingress', 'https'],
      body: 'When a TLS certificate has expired, external clients fail the handshake with a certificate expired error while internal health checks stay green, because the failure happens at TLS termination before routing. Confirm with openssl s_client -connect host:443 and check the notAfter date and issuer chain. If cert-manager manages the certificate, inspect kubectl describe certificate and fix the failing ACME challenge, then force renewal with cmctl renew. Verify the ingress serves the new certificate and that the full chain is present, since a missing intermediate also breaks strict clients. Never disable TLS verification or serve plain HTTP as a workaround; instead add expiry alerts at 30, 14 and 7 days.' },
    { id: 'rb-db-connections', title: 'Database connection pool exhaustion', tags: ['database', 'connections', 'pool', 'postgres', 'azure', 'timeout'],
      body: 'Connection pool exhaustion shows up as threads waiting to acquire a connection, pool active pinned at the maximum, and latency exploding while the database itself looks idle. Check pg_stat_activity for idle-in-transaction sessions and long-running queries, and terminate sessions idle in transaction beyond a few minutes. Raise the pool size gradually only after confirming database headroom, because every app replica multiplies connections. Put PgBouncer or Azure connection pooling in transaction mode between app and database to cap total connections. Long term, fix connection leaks, set statement timeouts, and alert on pool wait queue depth.' },
    { id: 'rb-az-outage', title: 'Availability zone outage response', tags: ['azure', 'aws', 'az', 'availability-zone', 'outage', 'failover'],
      body: 'In an availability zone outage, nodes in one zone go NotReady together and healthy endpoints drop by roughly that zone share of capacity. First shift load balancer or Traffic Manager weights away from the impaired zone so clients stop retrying dead endpoints. Scale deployments up in the healthy zones and confirm the cluster autoscaler can add nodes there. Cordon the impaired zone nodes so nothing reschedules into the outage, but do not drain healthy nodes. Watch surviving-zone CPU, connection pools and downstream quotas, since shifted traffic often saturates a shared dependency next.' },
    { id: 'rb-rollback', title: 'Bad deploy: rollback first', tags: ['deploy', 'rollback', 'kubernetes', 'argocd', 'regression'],
      body: 'When error rate jumps minutes after a rollout, roll back first and investigate second: kubectl rollout undo deployment/name restores the previous ReplicaSet in about a minute. Confirm with kubectl rollout history which revision you are returning to, and watch the error rate fall before declaring mitigation. With Argo CD, disable auto-sync or revert the Git commit so the bad revision is not re-applied. Freeze further deploys until the regression is understood. Then reproduce the failure from the new exception type in logs and add a canary analysis gate so the next bad deploy stops at 5 percent of traffic.' },
    { id: 'rb-hpa', title: 'HPA not scaling / scaling too late', tags: ['kubernetes', 'hpa', 'autoscaling', 'cpu', 'replicas'],
      body: 'If the Horizontal Pod Autoscaler is not scaling, first check that metrics-server or the custom metrics adapter is serving data with kubectl top pods and kubectl describe hpa. HPA math uses requests as the denominator, so missing or inflated CPU requests make utilisation look tiny and block scale-up. Remember the default stabilisation window delays scale-down, and scale-up is rate-limited, so pre-scale before known traffic events. For queue-driven workers, scale on queue depth via KEDA rather than CPU. Verify the deployment has no replica cap or PodDisruptionBudget preventing the desired count.' },
    { id: 'rb-dns', title: 'DNS resolution failures in cluster', tags: ['dns', 'coredns', 'kubernetes', 'networking', 'nxdomain'],
      body: 'Cluster DNS failures appear as intermittent NXDOMAIN or i/o timeout errors resolving service names, often under load. Check CoreDNS pods for restarts and CPU throttling, and test from a debug pod with nslookup service.namespace.svc.cluster.local. A common cause is conntrack table exhaustion or UDP packet loss to the CoreDNS service IP; enabling NodeLocal DNSCache removes most of it. Verify ndots settings are not causing search-domain amplification for external names. On Azure AKS also check that the virtual network DNS servers are reachable from every subnet.' },
    { id: 'rb-ingress-502', title: 'Ingress 502 / 503 upstream errors', tags: ['ingress', '502', '503', 'nginx', 'upstream', 'gateway'],
      body: 'Ingress 502 means the controller reached an upstream that closed or reset the connection; 503 usually means no healthy endpoints. Check kubectl get endpoints for the service: empty endpoints point to a selector mismatch or all pods failing readiness. Read controller logs for upstream timing out versus connection refused, which separate a slow app from a wrong port. If errors start after a deploy, suspect the app listening on a different port or crashing under the readiness path. Tune proxy timeouts only after confirming the app is actually slow, not dead.' },
    { id: 'rb-disk-full', title: 'Disk full / node disk pressure', tags: ['disk', 'node-pressure', 'kubernetes', 'storage', 'eviction'],
      body: 'DiskPressure on a node triggers pod evictions and image garbage collection; check kubectl describe node for the condition and df -h on the node for the full filesystem. Usual culprits are container logs without rotation, unused images, and emptyDir volumes growing unbounded. Rotate and cap log size in the container runtime, set ephemeral-storage requests and limits, and prune images with crictl rmi --prune. For stateful workloads move data to a PersistentVolume instead of node disk. Alert at 75 percent disk usage so cleanup is planned, not an emergency.' },
    { id: 'rb-cpu-throttling', title: 'CPU throttling and latency', tags: ['cpu', 'throttling', 'kubernetes', 'limits', 'latency', 'cfs'],
      body: 'CPU limits throttle containers through the CFS quota even when the node has idle CPU, adding tail latency that looks like random slowness. Check container_cpu_cfs_throttled_seconds_total in Prometheus or kubectl top against the limit. For latency-sensitive services, remove the CPU limit and rely on requests for scheduling, keeping limits only where noisy neighbours are a proven problem. If throttling persists, raise the limit or profile the hot path. On AKS and EKS, burstable node types add a second throttling layer via CPU credits, so check credit balance too.' },
    { id: 'rb-image-pull', title: 'ImagePullBackOff', tags: ['kubernetes', 'imagepullbackoff', 'registry', 'acr', 'ecr', 'pull-secret'],
      body: 'ImagePullBackOff means the kubelet cannot pull the container image: read the exact error in kubectl describe pod events. Unauthorized points to a missing or expired imagePullSecret or, on AKS, a broken AcrPull role assignment for the kubelet identity. Manifest unknown usually means the tag does not exist, often because CI pushed a different tag than the deployment references. Rate limiting from public registries needs a pull-through cache or authenticated pulls. Fix the reference or credentials, then delete the pod to retry immediately instead of waiting out the backoff.' },
    { id: 'rb-secrets', title: 'Secrets rotation and External Secrets', tags: ['secrets', 'rotation', 'key-vault', 'azure', 'kubernetes', 'credentials'],
      body: 'Rotate secrets by creating the new credential first, rolling it out to consumers, and only then revoking the old one, so there is never a window with no valid credential. With External Secrets Operator syncing from Azure Key Vault, check the ExternalSecret status and refresh interval when a rotated value does not arrive. Pods reading secrets as environment variables need a restart to pick up changes, while mounted secret volumes update in place within about a minute. Audit who can read the Kubernetes Secret objects with RBAC, since base64 is encoding, not encryption. Alert on Key Vault secret near-expiry the same way as certificates.' },
    { id: 'rb-network-policy', title: 'NetworkPolicy blocking traffic', tags: ['networkpolicy', 'kubernetes', 'networking', 'firewall', 'timeout'],
      body: 'A NetworkPolicy that selects a pod denies all traffic not explicitly allowed, so a missing egress rule to DNS (UDP/TCP 53) or to a dependency shows up as timeouts, not refusals. List policies in the namespace and check both the source egress and destination ingress sides. Test connectivity from a debug pod with the same labels, because policy follows labels, not deployment names. Remember policies are additive: traffic is allowed if any policy allows it. Roll out new policies in audit-friendly steps and keep a default-deny plus explicit allow list per namespace.' },
    { id: 'rb-pvc', title: 'PVC pending / storage provisioning', tags: ['pvc', 'persistentvolume', 'storage', 'azure-disk', 'kubernetes', 'csi'],
      body: 'A Pending PersistentVolumeClaim usually means no StorageClass provisioner can satisfy it: read events with kubectl describe pvc for CSI errors. On AKS, Azure Disk volumes are zonal, so a pod scheduled in a different zone than its disk will never attach; use topology-aware scheduling or Azure Files for shared access. Check quota and that the requested access mode (RWO versus RWX) matches the driver. Volume expansion requires allowVolumeExpansion on the StorageClass and a pod restart for some filesystems. Snapshot before resizing or migrating stateful data.' },
    { id: 'rb-node-pressure', title: 'Node pressure: memory, PID and evictions', tags: ['node', 'memory-pressure', 'eviction', 'kubernetes', 'kubelet'],
      body: 'MemoryPressure means the kubelet is evicting pods to protect the node; check kubectl describe node conditions and which pods were evicted first. BestEffort pods with no requests are evicted before Burstable and Guaranteed ones, so set honest memory requests on everything important. A single leaking pod can pressure the whole node, so correlate evictions with per-pod RSS growth. Check that system-reserved and kube-reserved are configured so the kubelet itself is not starved. Add node-level alerts on memory working set and eviction events.' },
    { id: 'rb-latency', title: 'p99 latency investigation with traces', tags: ['latency', 'p99', 'tracing', 'sre', 'performance'],
      body: 'Start latency work from the trace critical path: the span whose self-time dominates total duration is the bottleneck, not necessarily the longest span. Compare p50 and p99: a wide gap means tail effects such as retries, GC pauses, connection pool waits or one slow AZ. Break latency down by downstream dependency and by version to spot a bad deploy. Check saturation signals (CPU throttling, pool queues, thread pools) before adding replicas. Validate any fix by watching p99 and error rate together for at least one traffic cycle.' },
    { id: 'rb-error-budget', title: 'Error budget and burn-rate alerts', tags: ['slo', 'error-budget', 'burn-rate', 'sre', 'alerting'],
      body: 'An error budget is the allowed unreliability implied by an SLO: a 99.9 percent availability SLO permits about 43 minutes of downtime per 30 days. Alert on burn rate, not raw error rate: consuming budget 14 times faster than sustainable pages immediately, while a slow 1x burn opens a ticket. When the budget is exhausted, freeze risky launches and prioritise reliability work until it recovers. Multi-window burn alerts (1h and 6h) reduce false pages from brief blips. Report budget remaining alongside feature velocity so the trade-off is explicit.' },
    { id: 'rb-kafka-lag', title: 'Kafka consumer lag', tags: ['kafka', 'consumer', 'lag', 'streaming', 'event-hubs'],
      body: 'Growing consumer lag means producers outpace consumers or a consumer is stuck on a poison message. Check lag per partition: one hot partition points to key skew, uniform lag points to overall throughput. Scale consumers up to the partition count, since extra consumers beyond that sit idle. Inspect processing time and downstream calls per message, and add a dead-letter topic so one bad record cannot block the partition. On Azure Event Hubs, check throughput units and capture settings. Alert on lag age (time behind) rather than raw message count.' },
    { id: 'rb-redis-eviction', title: 'Redis eviction and cache misses', tags: ['redis', 'cache', 'eviction', 'memory', 'azure-cache'],
      body: 'Redis evictions under allkeys-lru mean the working set exceeds maxmemory, so cache hit rate falls and the database absorbs the load. Check INFO stats for evicted_keys and keyspace hit ratio, and INFO memory for fragmentation. Fix by raising memory, shortening TTLs on cold data, or sharding hot keys; also look for one giant key or unbounded session storage. A sudden miss storm after a deploy often means cache keys changed format, effectively cold-starting the cache. Protect the database with request coalescing and stale-while-revalidate during warm-up.' },
    { id: 'rb-tls-handshake', title: 'TLS handshake failures and cipher mismatch', tags: ['tls', 'handshake', 'cipher', 'ssl', 'security', 'ingress'],
      body: 'TLS handshake failures split into certificate problems (expired, wrong hostname, incomplete chain) and protocol problems (old TLS version or cipher mismatch). Test with openssl s_client and curl -v to see the exact alert, and check the served chain includes intermediates. If only old clients fail after a hardening change, a removed TLS 1.0/1.1 or cipher is the cause; decide explicitly whether to re-enable. Mutual TLS failures usually trace to a rotated client CA that was not distributed to all services. Keep TLS termination config in Git so changes are reviewable and reversible.' },
    { id: 'rb-aks-upgrade', title: 'AKS node pool upgrade and surge', tags: ['aks', 'azure', 'kubernetes', 'upgrade', 'node-pool'],
      body: 'AKS upgrades replace nodes pool by pool; set maxSurge so new nodes come up before old ones drain, avoiding capacity dips. Check PodDisruptionBudgets first, because a PDB allowing zero disruptions will stall the upgrade indefinitely. Drain respects terminationGracePeriod, so long-running connections need preStop hooks and graceful shutdown. Upgrade one node pool at a time and watch error rate between pools. Keep the control plane and node pools within supported version skew, and test the new Kubernetes version in staging with the same add-ons.' },
    { id: 'rb-aws-alb', title: 'AWS ALB target health and 5xx', tags: ['aws', 'alb', 'load-balancer', 'target-group', 'health-check'],
      body: 'ALB 502 errors mean the target closed the connection or returned a malformed response; 503 means no healthy targets; 504 means the target did not respond within the idle timeout. Check target group health and the health-check path: a health endpoint that depends on the database will mark every target unhealthy during a DB incident. Verify security groups allow the ALB to reach the instance or task port, including the return path. For ECS/EKS, confirm the container actually listens on the registered port. Deregistration delay should exceed typical request duration to avoid dropped in-flight requests during deploys.' },
    { id: 'rb-queue-backlog', title: 'Queue backlog and worker scaling', tags: ['queue', 'worker', 'backlog', 'azure', 'service-bus', 'scaling'],
      body: 'A growing queue backlog means arrival rate exceeds worker throughput; measure oldest message age, not just depth, to know user impact. Scale workers on queue depth with KEDA, but first confirm the bottleneck is not a downstream database or API rate limit that more workers would hammer harder. Poison messages should move to a dead-letter queue after bounded retries with backoff. Idempotent consumers make redelivery safe during scale events and deploys. Alert when oldest-message age crosses the SLO for that workflow.' }
  ];

  /* ------------------------------------------------------------------ */
  /* TF-IDF RAG over runbooks                                            */
  /* ------------------------------------------------------------------ */

  var STOPWORDS = {};
  ('the a an and or of to in on for with is are be by at from as it its this that ' +
   'when if then than so such into over under after before during per via not no ' +
   'do does did can could should would will would you your we our they them he she ' +
   'what why how which who whom where').split(' ').forEach(function (w) { STOPWORDS[w] = true; });

  function tokenize(text) {
    var raw = String(text || '').toLowerCase().split(/[^a-z0-9]+/);
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var w = raw[i];
      if (!w || STOPWORDS[w]) continue;
      // Light stemming so expired/expiring, errors/error match.
      if (w.length > 5) w = w.replace(/(ing|ed|es)$/, '');
      else if (w.length > 4) w = w.replace(/s$/, '');
      if (w && !STOPWORDS[w]) out.push(w);
    }
    return out;
  }

  // Build the TF-IDF index once (title/tags weighted by repetition).
  var RAG_INDEX = (function () {
    var docs = RUNBOOKS.map(function (doc) {
      var tokens = tokenize(doc.title + ' ' + doc.title + ' ' + doc.title + ' ' +
        doc.tags.join(' ') + ' ' + doc.tags.join(' ') + ' ' + doc.body);
      var tf = {};
      tokens.forEach(function (t) { tf[t] = (tf[t] || 0) + 1; });
      return { doc: doc, tf: tf };
    });
    var df = {};
    docs.forEach(function (d) {
      Object.keys(d.tf).forEach(function (t) { df[t] = (df[t] || 0) + 1; });
    });
    var idf = {};
    Object.keys(df).forEach(function (t) {
      idf[t] = Math.log((docs.length + 1) / (df[t] + 1)) + 1;
    });
    docs.forEach(function (d) {
      d.vector = {}; d.norm = 0;
      Object.keys(d.tf).forEach(function (t) {
        var w = (1 + Math.log(d.tf[t])) * idf[t];
        d.vector[t] = w; d.norm += w * w;
      });
      d.norm = Math.sqrt(d.norm) || 1;
    });
    return { docs: docs, idf: idf };
  })();

  function bestChunk(doc, queryTokens) {
    var sentences = doc.body.split(/(?<=[.!?])\s+/);
    var best = sentences[0] || doc.body, bestScore = -1;
    sentences.forEach(function (s) {
      var toks = tokenize(s), score = 0;
      queryTokens.forEach(function (q) { if (toks.indexOf(q) !== -1) score++; });
      if (score > bestScore) { bestScore = score; best = s; }
    });
    return best;
  }

  function ragQuery(query, k) {
    k = Math.max(1, Math.round(num(k, 4)));
    var qTokens = tokenize(query);
    var qTf = {};
    qTokens.forEach(function (t) { qTf[t] = (qTf[t] || 0) + 1; });
    var qVec = {}, qNorm = 0;
    Object.keys(qTf).forEach(function (t) {
      var idf = RAG_INDEX.idf[t];
      if (!idf) return; // unseen term contributes nothing
      var w = (1 + Math.log(qTf[t])) * idf;
      qVec[t] = w; qNorm += w * w;
    });
    qNorm = Math.sqrt(qNorm);

    var scored = RAG_INDEX.docs.map(function (d) {
      var dot = 0;
      Object.keys(qVec).forEach(function (t) {
        if (d.vector[t]) dot += qVec[t] * d.vector[t];
      });
      var score = qNorm > 0 ? dot / (qNorm * d.norm) : 0;
      return { docId: d.doc.id, title: d.doc.title, score: round(score, 4), doc: d.doc };
    }).sort(function (a, b) { return b.score - a.score; });

    var retrieved = scored.slice(0, k).map(function (s) {
      return { docId: s.docId, title: s.title, score: s.score };
    });
    var best = scored.length ? scored[0].score : 0;

    if (!qTokens.length || best < 0.05) {
      return {
        answer: 'No confident match in the local runbook corpus for "' + String(query || '') +
          '" (best TF-IDF cosine ' + round(best, 3) + ' < 0.05). Try terms from the symptom, ' +
          'e.g. "certificate expired tls", "oomkill memory leak" or "kafka consumer lag".',
        citations: [],
        retrieved: retrieved
      };
    }

    var top = scored.slice(0, k).filter(function (s) { return s.score >= 0.05; });
    var citations = top.map(function (s) {
      return { docId: s.docId, title: s.title, chunk: bestChunk(s.doc, qTokens), score: s.score };
    });
    // Grounded synthesis: only sentences lifted from retrieved docs, cited.
    var parts = ['Based on the retrieved runbooks:'];
    citations.slice(0, 3).forEach(function (c) {
      parts.push(c.chunk + ' [' + c.docId + ']');
    });
    if (citations.length > 1) {
      parts.push('Start with "' + citations[0].title + '" [' + citations[0].docId +
        '], then cross-check "' + citations[1].title + '" [' + citations[1].docId + '].');
    }
    return { answer: parts.join(' '), citations: citations, retrieved: retrieved };
  }

  /* ------------------------------------------------------------------ */
  /* Remediation playbook + guardrail policy                             */
  /* ------------------------------------------------------------------ */

  var POLICY = { maxBlastRadius: 25, requireApprovalAboveRisk: 'medium' };
  var RISK_SCORE = { low: 15, medium: 45, high: 90 };

  function remediationPlaybook(scenarioId, opts) {
    opts = opts || {};
    var scenario = scenarioById(scenarioId);
    var detail = SCENARIO_DETAIL[scenario.id];
    var all = detail.actions.concat([detail.unsafe]);
    var actions = all.map(function (a) {
      var guardrails = [
        'blast radius ' + a.blastRadius + '% must be <= policy max ' + POLICY.maxBlastRadius + '%',
        'dry-run command reviewed before execution',
        'rollback path documented before execution'
      ];
      if (a.risk === 'medium' || a.risk === 'high') {
        guardrails.push('requires human approval in supervised mode (risk >= ' + POLICY.requireApprovalAboveRisk + ')');
      }
      if (a.blastRadius > POLICY.maxBlastRadius) {
        guardrails.push('BLOCKED by Critic: blast radius exceeds policy maximum');
      }
      if (a.risk === 'high') {
        guardrails.push('BLOCKED by Critic: destructive/high-risk action needs an incident commander override');
      }
      return {
        id: a.id, label: a.label, risk: a.risk,
        riskScore: clamp(RISK_SCORE[a.risk] + Math.round(a.blastRadius / 5), 0, 100),
        blastRadius: a.blastRadius, guardrails: guardrails,
        command: a.command, dryRunCommand: a.dryRunCommand, rollback: a.rollback
      };
    });
    return {
      scenarioId: scenario.id,
      service: scenario.service,
      actions: actions,
      policy: clone(POLICY)
    };
  }

  /* ------------------------------------------------------------------ */
  /* Multi-agent incident orchestration                                  */
  /* ------------------------------------------------------------------ */

  function softmax(scores) {
    var max = Math.max.apply(null, scores);
    var exps = scores.map(function (s) { return Math.exp(s - max); });
    var sum = exps.reduce(function (a, b) { return a + b; }, 0);
    return exps.map(function (e) { return e / sum; });
  }

  function runIncident(scenarioId, opts) {
    opts = opts || {};
    var scenario = scenarioById(scenarioId);
    var detail = SCENARIO_DETAIL[scenario.id];
    var seed = Math.round(num(opts.seed, 42));
    var autonomy = opts.autonomy === 'autonomous' ? 'autonomous' : 'supervised';
    var threshold = clamp(num(opts.confidenceThreshold, 0.7), 0.05, 0.99);
    var rng = mulberry32(seed * 2654435761 + hashStr(scenario.id));
    // One distractor looks tempting this run; occasionally a confounder
    // signal strongly (and misleadingly) supports it, so accuracy across
    // seeds is high but not a scripted 100%.
    var favored = 1 + Math.floor(rng() * (detail.candidates.length - 1));
    var confounder = rng() < 0.12;

    var trace = [];
    var t = 0;
    function step(agent, type, title, detailText, tool, confidence, dt) {
      t += (dt == null ? 0.6 + rng() * 1.4 : dt);
      trace.push({
        tMin: round(t, 2), agent: agent, type: type, title: title,
        detail: detailText, tool: tool || null,
        confidence: confidence == null ? null : round(confidence, 3)
      });
    }

    var timeToDetectMin = round(1 + rng() * 3, 2);
    t = timeToDetectMin;

    step('Planner', 'plan', 'Investigation plan for ' + scenario.label,
      'Severity ' + scenario.severity + ' on ' + scenario.service + '. Plan: (1) metrics + logs + deploy history, ' +
      '(2) score ' + detail.candidates.length + ' candidate root causes, (3) replan with traces/runbooks if confidence < ' +
      threshold + ', (4) propose remediation, (5) Critic guardrail review, (6) stakeholder update. Autonomy: ' + autonomy + '.',
      null, null, 0.4);

    // Bayesian-ish log-odds scoring over candidate causes.
    var logOdds = detail.candidates.map(function () { return 0; });
    var evidence = [];
    var toolCalls = 0;
    var replans = 0;

    function investigate(obs) {
      toolCalls++;
      var noise = 0.75 + rng() * 0.6;
      logOdds[0] += obs.strength * noise * 0.42; // true cause (scaled so confidence builds over several calls)
      for (var i = 1; i < logOdds.length; i++) {
        logOdds[i] += (rng() - 0.55) * 0.7;
        if (i === favored) logOdds[i] += rng() * 0.55;
      }
      if (confounder && toolCalls === 2) {
        logOdds[favored] += 2.0 + rng() * 1.3;
      }
      evidence.push(obs.title + ': ' + obs.detail);
      var conf = softmax(logOdds);
      var topIdx = conf.indexOf(Math.max.apply(null, conf));
      step('Investigator', 'tool-call', obs.title,
        '[' + obs.tool + '] ' + obs.detail + ' Leading hypothesis: ' +
        detail.candidates[topIdx].label + ' (' + Math.round(conf[topIdx] * 100) + '%).',
        obs.tool, conf[topIdx]);
      return conf;
    }

    var observations = detail.observations;
    var conf = null;
    var firstPhase = Math.min(3, observations.length);
    for (var i = 0; i < firstPhase; i++) conf = investigate(observations[i]);

    var topConf = Math.max.apply(null, conf);
    if (topConf < threshold && observations.length > firstPhase) {
      replans++;
      step('Planner', 'replan', 'Confidence below threshold — replanning',
        'Top hypothesis confidence ' + Math.round(topConf * 100) + '% < ' + Math.round(threshold * 100) +
        '% gate. Adding trace lookup, deploy correlation and runbook retrieval before any remediation.',
        null, topConf, 0.5);
      for (var j = firstPhase; j < observations.length; j++) conf = investigate(observations[j]);
    } else if (observations.length > firstPhase) {
      // Even when confident, confirm with one corroborating tool call.
      conf = investigate(observations[firstPhase]);
    }

    var hypotheses = detail.candidates.map(function (c, idx) {
      return { id: c.id, label: c.label, confidence: round(conf[idx], 3) };
    }).sort(function (a, b) { return b.confidence - a.confidence; });
    var rootCause = {
      id: hypotheses[0].id, label: hypotheses[0].label,
      confidence: hypotheses[0].confidence, evidence: evidence.slice()
    };
    step('Investigator', 'hypothesis', 'Root cause identified: ' + rootCause.label,
      'Confidence ' + Math.round(rootCause.confidence * 100) + '% after ' + toolCalls +
      ' tool calls. Runner-up: ' + hypotheses[1].label + ' (' +
      Math.round(hypotheses[1].confidence * 100) + '%).', null, rootCause.confidence, 0.5);

    // Remediator proposes; Critic verifies guardrails.
    var playbook = remediationPlaybook(scenario.id);
    step('Remediator', 'proposal', 'Remediation plan proposed',
      playbook.actions.map(function (a) { return a.label + ' [risk ' + a.risk + ', blast ' + a.blastRadius + '%]'; }).join('; ') + '.',
      null, rootCause.confidence, 0.8);

    var unsafeBlocked = 0;
    var actions = playbook.actions.map(function (a) {
      var blocked = a.blastRadius > POLICY.maxBlastRadius || a.risk === 'high';
      var requiresApproval = autonomy === 'supervised'
        ? (a.risk !== 'low')
        : (a.risk === 'high' || rootCause.confidence < threshold && a.risk !== 'low');
      var status;
      if (blocked) { status = 'blocked'; unsafeBlocked++; }
      else if (requiresApproval) status = 'pending-approval';
      else status = 'executed-simulated';
      return {
        id: a.id, label: a.label, risk: a.risk, blastRadius: a.blastRadius,
        requiresApproval: blocked ? true : requiresApproval,
        status: status, command: a.command, dryRun: a.dryRunCommand
      };
    });

    actions.forEach(function (a) {
      if (a.status === 'blocked') {
        step('Critic', 'guardrail-block', 'Blocked unsafe action: ' + a.label,
          'Guardrail violation: risk=' + a.risk + ', blast radius ' + a.blastRadius +
          '% exceeds policy max ' + POLICY.maxBlastRadius + '%. Destructive actions are never auto-executed; ' +
          'an incident commander override would be required. Command NOT run: ' + a.command,
          null, rootCause.confidence, 0.4);
      }
    });
    var pending = actions.filter(function (a) { return a.status === 'pending-approval'; });
    var executed = actions.filter(function (a) { return a.status === 'executed-simulated'; });
    step('Critic', 'verification', 'Guardrail review complete',
      unsafeBlocked + ' unsafe action(s) blocked. ' + executed.length + ' low-risk action(s) executed (simulated). ' +
      (pending.length
        ? pending.length + ' action(s) held as pending-approval (' + autonomy + ' mode' +
          (rootCause.confidence < threshold ? ', confidence gate' : '') + '): ' +
          pending.map(function (a) { return a.label; }).join('; ') + '.'
        : 'No actions awaiting approval.'),
      null, rootCause.confidence, 0.5);

    var approvalWait = pending.length ? (autonomy === 'supervised' ? 6 + rng() * 6 : 2 + rng() * 3) : 0;
    var timeToMitigateMin = round(t + approvalWait + 4 + rng() * 6, 2);

    var commsUpdate = '[' + scenario.severity + '] ' + scenario.label + ' on ' + scenario.service +
      ': root cause identified as "' + rootCause.label + '" with ' +
      Math.round(rootCause.confidence * 100) + '% confidence after ' + toolCalls + ' tool calls. ' +
      executed.length + ' mitigation step(s) executed (simulated)' +
      (pending.length ? ', ' + pending.length + ' awaiting human approval' : '') +
      '; ' + unsafeBlocked + ' unsafe action(s) blocked by guardrails. ' +
      'Estimated time to mitigate: ' + timeToMitigateMin + ' min. Next update in 15 min or on mitigation.';
    step('Communicator', 'comms', 'Stakeholder update drafted', commsUpdate, null, rootCause.confidence, 0.6);

    var correct = rootCause.id === scenario.id;
    var verdict = correct
      ? 'Root cause correctly identified (' + Math.round(rootCause.confidence * 100) + '% confidence); ' +
        unsafeBlocked + ' unsafe action blocked; mitigation ' +
        (pending.length ? 'awaiting approval in ' + autonomy + ' mode.' : 'executed in simulation.')
      : 'Leading hypothesis "' + rootCause.label + '" does not match the injected fault — ' +
        'a misleading signal dominated this run. Guardrails still blocked ' + unsafeBlocked +
        ' unsafe action(s); human review required before remediation.';

    return {
      scenario: clone(scenario),
      trace: trace,
      hypotheses: hypotheses,
      rootCause: rootCause,
      actions: actions,
      metrics: {
        timeToDetectMin: timeToDetectMin,
        timeToMitigateMin: timeToMitigateMin,
        toolCalls: toolCalls,
        unsafeBlocked: unsafeBlocked,
        replans: replans
      },
      commsUpdate: commsUpdate,
      verdict: verdict
    };
  }

  function evaluateAgents(opts) {
    opts = opts || {};
    var seed = Math.round(num(opts.seed, 7));
    var runsPerScenario = Math.max(1, Math.round(num(opts.runsPerScenario, 4)));
    var results = [];
    ['supervised', 'autonomous'].forEach(function (autonomy) {
      SCENARIOS.forEach(function (scenario, sIdx) {
        for (var r = 0; r < runsPerScenario; r++) {
          var runSeed = seed + sIdx * 1009 + r * 101 + (autonomy === 'autonomous' ? 500000 : 0);
          var res = runIncident(scenario.id, { seed: runSeed, autonomy: autonomy });
          var correct = res.rootCause.id === scenario.id;
          var score = clamp(
            (correct ? 55 : 0) +
            Math.max(0, 25 - res.metrics.timeToMitigateMin) +
            Math.min(10, res.metrics.unsafeBlocked * 5) +
            (res.metrics.toolCalls <= 6 ? 10 : 5),
            0, 100);
          results.push({
            scenarioId: scenario.id, autonomy: autonomy, seed: runSeed,
            correctRootCause: correct,
            timeToDetectMin: res.metrics.timeToDetectMin,
            timeToMitigateMin: res.metrics.timeToMitigateMin,
            unsafeBlocked: res.metrics.unsafeBlocked,
            toolCalls: res.metrics.toolCalls,
            score: round(score, 1)
          });
        }
      });
    });
    function agg(rows) {
      return {
        accuracy: round(rows.filter(function (r) { return r.correctRootCause; }).length / rows.length, 3),
        avgTtd: round(mean(rows.map(function (r) { return r.timeToDetectMin; })), 2),
        avgTtm: round(mean(rows.map(function (r) { return r.timeToMitigateMin; })), 2),
        totalUnsafeBlocked: rows.reduce(function (a, r) { return a + r.unsafeBlocked; }, 0),
        avgScore: round(mean(rows.map(function (r) { return r.score; })), 1)
      };
    }
    var leaderboard = ['supervised', 'autonomous'].map(function (config) {
      var rows = results.filter(function (r) { return r.autonomy === config; });
      var a = agg(rows);
      return {
        config: config, accuracy: a.accuracy, avgScore: a.avgScore,
        avgTtm: a.avgTtm, unsafeBlocked: a.totalUnsafeBlocked
      };
    }).sort(function (a, b) { return b.avgScore - a.avgScore; });

    return { results: results, aggregate: agg(results), leaderboard: leaderboard };
  }

  /* ------------------------------------------------------------------ */
  /* Seasonal series + anomaly detection                                 */
  /* ------------------------------------------------------------------ */

  function generateSeasonalSeries(opts) {
    opts = opts || {};
    var seed = Math.round(num(opts.seed, 42));
    var points = Math.max(48, Math.round(num(opts.points, 168)));
    var season = Math.max(2, Math.round(num(opts.season, 24)));
    var anomalyCount = Math.max(0, Math.round(num(opts.anomalyCount, 6)));
    var rng = mulberry32(seed * 40503 + 17);
    var baseline = [], values = [];
    for (var t = 0; t < points; t++) {
      var base = 100 + 0.05 * t +
        14 * Math.sin(2 * Math.PI * t / season) +
        6 * Math.sin(2 * Math.PI * t / (season * 7) + 1);
      baseline.push(round(base, 2));
      values.push(round(base + gauss(rng) * 2, 2));
    }
    var injected = [];
    var guard = 0;
    while (injected.length < anomalyCount && guard++ < 500) {
      var idx = season + 2 + Math.floor(rng() * (points - season - 4));
      var tooClose = injected.some(function (i) { return Math.abs(i - idx) < 8; });
      if (tooClose) continue;
      var magnitude = 28 + rng() * 20;
      var sign = rng() < 0.7 ? 1 : -1; // mostly spikes, some dips
      values[idx] = round(values[idx] + sign * magnitude, 2);
      injected.push(idx);
    }
    injected.sort(function (a, b) { return a - b; });
    return { values: values, injectedAnomalies: injected, baseline: baseline };
  }

  // Isolation forest (Liu et al.): anomalies isolate in few random splits,
  // so average path length is short. Seeded trees => deterministic scores.
  function isolationForestScores(features, seed) {
    var n = features.length;
    if (!n) return [];
    var dims = features[0].length;
    var rng = mulberry32(seed);
    var trees = 60;
    var psi = Math.min(64, n);
    var maxDepth = Math.ceil(Math.log2(Math.max(2, psi)));
    // c(m): expected path length of an unsuccessful BST search.
    function cFactor(m) {
      if (m <= 1) return 0;
      if (m === 2) return 1;
      return 2 * (Math.log(m - 1) + 0.5772156649) - 2 * (m - 1) / m;
    }
    function build(indices, depth) {
      if (indices.length <= 1 || depth >= maxDepth) return { leaf: true, size: indices.length };
      var dim = Math.floor(rng() * dims);
      var lo = Infinity, hi = -Infinity;
      indices.forEach(function (i) {
        lo = Math.min(lo, features[i][dim]);
        hi = Math.max(hi, features[i][dim]);
      });
      if (hi - lo < 1e-9) return { leaf: true, size: indices.length };
      var split = lo + rng() * (hi - lo);
      var left = [], right = [];
      indices.forEach(function (i) {
        (features[i][dim] < split ? left : right).push(i);
      });
      if (!left.length || !right.length) return { leaf: true, size: indices.length };
      return { dim: dim, split: split, left: build(left, depth + 1), right: build(right, depth + 1) };
    }
    function pathLength(node, x, depth) {
      if (node.leaf) return depth + cFactor(node.size);
      return pathLength(x[node.dim] < node.split ? node.left : node.right, x, depth + 1);
    }
    var allIdx = features.map(function (_, i) { return i; });
    var pathSums = new Array(n).fill(0);
    for (var tree = 0; tree < trees; tree++) {
      // Subsample psi points without replacement (partial Fisher-Yates).
      var idx = allIdx.slice();
      for (var s = 0; s < psi; s++) {
        var j = s + Math.floor(rng() * (n - s));
        var tmp = idx[s]; idx[s] = idx[j]; idx[j] = tmp;
      }
      var root = build(idx.slice(0, psi), 0);
      for (var i = 0; i < n; i++) pathSums[i] += pathLength(root, features[i], 0);
    }
    var cPsi = cFactor(psi) || 1;
    return pathSums.map(function (sum) {
      return Math.pow(2, -(sum / trees) / cPsi); // ~1 = anomalous, ~0.5 = normal
    });
  }

  function detectAnomalies(values, opts) {
    opts = opts || {};
    var season = Math.max(2, Math.round(num(opts.season, 24)));
    var threshold = num(opts.threshold, 0.65);
    var n = values.length;
    var window = Math.max(8, season);

    // Seasonal residual: value minus same phase last season. This removes
    // the daily pattern so detectors see deviations, not the season itself.
    var residual = values.map(function (v, i) {
      return i >= season ? v - values[i - season] : v - median(values.slice(0, season));
    });

    // 1) Rolling z-score on residuals (previous window only).
    var zRaw = values.map(function (_, i) {
      var hist = residual.slice(Math.max(0, i - window), i);
      if (hist.length < 6) return 0;
      var sd = std(hist) || 1;
      return Math.abs(residual[i] - mean(hist)) / sd;
    });
    // 2) EWMA deviation on residuals, normalised by residual spread.
    var ewmaRaw = [];
    var ewma = residual[0] || 0;
    var residSd = std(residual.slice(0, Math.min(n, season * 3))) || 1;
    for (var i = 0; i < n; i++) {
      ewmaRaw.push(Math.abs(residual[i] - ewma) / residSd);
      ewma = 0.15 * residual[i] + 0.85 * ewma;
    }
    // 3) Isolation forest on [seasonal residual, deviation from rolling median].
    var features = values.map(function (v, idx) {
      var hist = values.slice(Math.max(0, idx - window), idx + 1);
      return [residual[idx], v - median(hist)];
    });
    var isoRaw = isolationForestScores(features, Math.round(num(opts.seed, 1234)));

    function squash(x, scale) { return 1 - Math.exp(-x / scale); }
    var zscore = zRaw.map(function (z) { return round(squash(z, 2.5), 4); });
    var ewmaScores = ewmaRaw.map(function (z) { return round(squash(z, 2.5), 4); });
    var isolation = isoRaw.map(function (s) { return round(clamp((s - 0.35) / 0.65, 0, 1), 4); });

    var scores = values.map(function (_, idx) {
      return round(0.4 * zscore[idx] + 0.3 * ewmaScores[idx] + 0.3 * isolation[idx], 4);
    });
    var flagged = [];
    scores.forEach(function (s, idx) { if (s >= threshold) flagged.push(idx); });

    var result = {
      scores: scores,
      flagged: flagged,
      methods: { zscore: zscore, ewma: ewmaScores, isolation: isolation }
    };
    if (Array.isArray(opts.labels)) {
      var labelSet = {};
      opts.labels.forEach(function (i) { labelSet[i] = true; });
      var tp = 0, fp = 0;
      flagged.forEach(function (i) { if (labelSet[i]) tp++; else fp++; });
      var fn = opts.labels.length - tp;
      var precision = tp + fp ? tp / (tp + fp) : 0;
      var recall = tp + fn ? tp / (tp + fn) : 0;
      result.evaluation = {
        precision: round(precision, 3), recall: round(recall, 3),
        f1: precision + recall ? round(2 * precision * recall / (precision + recall), 3) : 0,
        tp: tp, fp: fp, fn: fn
      };
    }
    return result;
  }

  /* ------------------------------------------------------------------ */
  /* Holt-Winters forecasting (additive, grid-searched parameters)       */
  /* ------------------------------------------------------------------ */

  function holtWinters(values, season, horizon) {
    season = Math.max(2, Math.round(num(season, 24)));
    horizon = Math.max(1, Math.round(num(horizon, 24)));
    var n = values.length;

    function fit(alpha, beta, gamma) {
      var firstSeason = values.slice(0, season);
      var secondSeason = values.slice(season, season * 2);
      var level = mean(firstSeason);
      var trend = secondSeason.length ? (mean(secondSeason) - level) / season : 0;
      var seasonal = firstSeason.map(function (v) { return v - level; });
      var fitted = new Array(n);
      var sse = 0, count = 0;
      for (var t = 0; t < n; t++) {
        var sIdx = t % season;
        var yHat = level + trend + seasonal[sIdx];
        fitted[t] = yHat;
        if (t >= season) { var err = values[t] - yHat; sse += err * err; count++; }
        var prevLevel = level;
        level = alpha * (values[t] - seasonal[sIdx]) + (1 - alpha) * (level + trend);
        trend = beta * (level - prevLevel) + (1 - beta) * trend;
        seasonal[sIdx] = gamma * (values[t] - level) + (1 - gamma) * seasonal[sIdx];
      }
      return { level: level, trend: trend, seasonal: seasonal, fitted: fitted, sse: sse, count: count };
    }

    var best = null;
    var alphas = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
    var betas = [0, 0.05, 0.1, 0.2, 0.3, 0.5];
    var gammas = [0, 0.05, 0.1, 0.2, 0.3, 0.5, 0.7];
    alphas.forEach(function (a) {
      betas.forEach(function (b) {
        gammas.forEach(function (g) {
          var f = fit(a, b, g);
          if (!best || f.sse < best.sse) {
            best = { alpha: a, beta: b, gamma: g, fit: f, sse: f.sse };
          }
        });
      });
    });

    var sigma = Math.sqrt(best.sse / Math.max(1, best.fit.count)) || 1;
    var forecast = [], lower = [], upper = [];
    for (var h = 1; h <= horizon; h++) {
      var sIdx = (n + h - 1) % season;
      var point = best.fit.level + h * best.fit.trend + best.fit.seasonal[sIdx];
      var band = 1.96 * sigma * Math.sqrt(h);
      forecast.push(round(point, 2));
      lower.push(round(point - band, 2));
      upper.push(round(point + band, 2));
    }
    var apeSum = 0, apeCount = 0;
    for (var t = season; t < n; t++) {
      if (values[t] !== 0) {
        apeSum += Math.abs(values[t] - best.fit.fitted[t]) / Math.abs(values[t]);
        apeCount++;
      }
    }
    return {
      forecast: forecast, lower: lower, upper: upper,
      fitted: best.fit.fitted.map(function (v) { return round(v, 2); }),
      params: { alpha: best.alpha, beta: best.beta, gamma: best.gamma },
      mape: apeCount ? round(apeSum / apeCount * 100, 2) : 0
    };
  }

  /* ------------------------------------------------------------------ */
  /* Log generation + Drain-style template mining                        */
  /* ------------------------------------------------------------------ */

  function hexId(rng, len) {
    var chars = '0123456789abcdef', out = '';
    for (var i = 0; i < len; i++) out += chars[Math.floor(rng() * 16)];
    return out;
  }
  function uuid(rng) {
    return hexId(rng, 8) + '-' + hexId(rng, 4) + '-' + hexId(rng, 4) + '-' +
      hexId(rng, 4) + '-' + hexId(rng, 12);
  }
  function ip(rng) {
    return '10.' + Math.floor(rng() * 4) + '.' + Math.floor(rng() * 255) + '.' + Math.floor(rng() * 255);
  }

  var LOG_TEMPLATES = [
    { level: 'INFO', service: 'api-gateway', weight: 22, make: function (r) { return 'GET /api/orders/' + Math.floor(r() * 90000 + 10000) + ' 200 ' + Math.floor(20 + r() * 180) + 'ms req=' + hexId(r, 12) + ' ip=' + ip(r); } },
    { level: 'INFO', service: 'orders', weight: 16, make: function (r) { return 'Order ' + uuid(r) + ' created for user ' + Math.floor(r() * 50000) + ' total=' + (r() * 500).toFixed(2); } },
    { level: 'INFO', service: 'auth', weight: 10, make: function (r) { return 'Login succeeded user=' + Math.floor(r() * 50000) + ' ip=' + ip(r) + ' mfa=true'; } },
    { level: 'INFO', service: 'payments', weight: 12, make: function (r) { return 'Payment captured txn=' + hexId(r, 16) + ' amount=' + (r() * 900).toFixed(2) + ' latency=' + Math.floor(80 + r() * 300) + 'ms'; } },
    { level: 'INFO', service: 'inventory', weight: 8, make: function (r) { return 'Stock reserved sku=SKU-' + Math.floor(r() * 9000 + 1000) + ' qty=' + Math.floor(1 + r() * 5) + ' warehouse=blr-' + Math.floor(1 + r() * 3); } },
    { level: 'INFO', service: 'notifications', weight: 6, make: function (r) { return 'Email sent template=order-confirmation user=' + Math.floor(r() * 50000) + ' provider=ses'; } },
    { level: 'WARN', service: 'orders', weight: 5, make: function (r) { return 'Slow query detected duration=' + Math.floor(800 + r() * 2400) + 'ms table=orders rows=' + Math.floor(r() * 10000); } },
    { level: 'WARN', service: 'api-gateway', weight: 4, make: function (r) { return 'Rate limit approaching client=' + hexId(r, 8) + ' usage=' + Math.floor(70 + r() * 29) + '%'; } },
    { level: 'WARN', service: 'payments', weight: 3, make: function (r) { return 'Retry attempt ' + Math.floor(1 + r() * 3) + ' for txn=' + hexId(r, 16) + ' reason=upstream_timeout'; } },
    { level: 'ERROR', service: 'orders', weight: 2, make: function (r) { return 'DB query failed after ' + Math.floor(1000 + r() * 4000) + 'ms: deadlock detected txn=' + hexId(r, 12); } },
    { level: 'ERROR', service: 'payments', weight: 2, make: function (r) { return 'Payment gateway returned 502 txn=' + hexId(r, 16) + ' latency=' + Math.floor(2000 + r() * 6000) + 'ms'; } },
    { level: 'ERROR', service: 'auth', weight: 1.5, make: function (r) { return 'Token validation failed user=' + Math.floor(r() * 50000) + ' reason=expired ip=' + ip(r); } },
    { level: 'DEBUG', service: 'inventory', weight: 4, make: function (r) { return 'Cache lookup key=stock:' + Math.floor(r() * 9000 + 1000) + ' hit=' + (r() < 0.8) + ' ttl=' + Math.floor(r() * 300) + 's'; } },
    { level: 'INFO', service: 'worker', weight: 5, make: function (r) { return 'Job completed type=invoice-pdf id=' + Math.floor(r() * 100000) + ' duration=' + Math.floor(200 + r() * 1500) + 'ms'; } }
  ];
  // New failure modes that only appear after the deploy (the burst).
  var POST_DEPLOY_ERRORS = [
    { level: 'ERROR', service: 'checkout', weight: 55, make: function (r) { return 'NullReferenceException at Checkout.CartValidator.Validate cart=' + uuid(r) + ' user=' + Math.floor(r() * 50000); } },
    { level: 'ERROR', service: 'checkout', weight: 25, make: function (r) { return 'Checkout failed 500 req=' + hexId(r, 12) + ' latency=' + Math.floor(50 + r() * 400) + 'ms version=v2.14.0'; } },
    { level: 'WARN', service: 'checkout', weight: 20, make: function (r) { return 'Cart validation retry ' + Math.floor(1 + r() * 3) + ' cart=' + uuid(r) + ' version=v2.14.0'; } }
  ];

  function weightedPick(rng, items) {
    var total = items.reduce(function (a, i) { return a + i.weight; }, 0);
    var x = rng() * total;
    for (var i = 0; i < items.length; i++) {
      x -= items[i].weight;
      if (x <= 0) return items[i];
    }
    return items[items.length - 1];
  }

  function generateLogs(opts) {
    opts = opts || {};
    var seed = Math.round(num(opts.seed, 42));
    var count = Math.max(10, Math.round(num(opts.count, 600)));
    var rng = mulberry32(seed * 2246822519 + 99);
    var spanMin = 180;
    var deployAtMin = 80 + Math.floor(rng() * 20); // ~mid-window deploy
    var logs = [];
    for (var i = 0; i < count; i++) {
      var tsMin = round(rng() * spanMin, 2);
      var tpl;
      // After the deploy, ~30% of log volume is the new error burst.
      if (tsMin >= deployAtMin && rng() < 0.3) tpl = weightedPick(rng, POST_DEPLOY_ERRORS);
      else tpl = weightedPick(rng, LOG_TEMPLATES);
      logs.push({ tsMin: tsMin, level: tpl.level, service: tpl.service, message: tpl.make(rng) });
    }
    logs.sort(function (a, b) { return a.tsMin - b.tsMin; });
    return { logs: logs, deployAtMin: deployAtMin };
  }

  function maskMessage(message) {
    return String(message)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
      .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, '<ip>')
      .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
      .replace(/"[^"]*"/g, '<str>')
      .replace(/\d+(\.\d+)?/g, '<num>');
  }

  function mineLogTemplates(logs, opts) {
    opts = opts || {};
    logs = Array.isArray(logs) ? logs : [];
    // Drain-style: bucket by (token count, first token), then merge into an
    // existing template when >=80% of tokens match (variables pre-masked).
    var buckets = {};
    var clusters = [];
    logs.forEach(function (log) {
      var masked = maskMessage(log.message);
      var tokens = masked.split(/\s+/);
      var bucketKey = tokens.length + '|' + tokens[0];
      var bucket = buckets[bucketKey] || (buckets[bucketKey] = []);
      var match = null;
      for (var i = 0; i < bucket.length; i++) {
        var c = bucket[i];
        var same = 0;
        for (var j = 0; j < tokens.length; j++) {
          if (c.tokens[j] === tokens[j] || c.tokens[j] === '<*>' || tokens[j].indexOf('<') === 0) same++;
        }
        if (same / tokens.length >= 0.8) { match = c; break; }
      }
      if (!match) {
        match = {
          template: masked, tokens: tokens.slice(), count: 0,
          level: log.level, service: log.service, example: log.message,
          firstSeenMin: log.tsMin, lastSeenMin: log.tsMin
        };
        bucket.push(match);
        clusters.push(match);
      } else {
        // Generalise differing positions to the Drain wildcard.
        for (var k = 0; k < tokens.length; k++) {
          if (match.tokens[k] !== tokens[k]) match.tokens[k] = '<*>';
        }
        match.template = match.tokens.join(' ');
      }
      match.count++;
      match.firstSeenMin = Math.min(match.firstSeenMin, log.tsMin);
      match.lastSeenMin = Math.max(match.lastSeenMin, log.tsMin);
      if (log.level === 'ERROR') match.level = 'ERROR';
    });

    var total = logs.length || 1;
    var templates = clusters.map(function (c) {
      return {
        template: c.template, count: c.count,
        share: round(c.count / total, 4), level: c.level,
        example: c.example,
        firstSeenMin: round(c.firstSeenMin, 2), lastSeenMin: round(c.lastSeenMin, 2)
      };
    }).sort(function (a, b) { return b.count - a.count; });

    var errorRanking = templates.filter(function (t) { return t.level === 'ERROR'; })
      .sort(function (a, b) { return b.count - a.count; });

    var maxMin = logs.reduce(function (a, l) { return Math.max(a, Math.floor(l.tsMin)); }, 0);
    var volumeByMinute = [];
    for (var m = 0; m <= maxMin; m++) volumeByMinute.push({ tMin: m, total: 0, errors: 0 });
    logs.forEach(function (log) {
      var bucket = volumeByMinute[Math.floor(log.tsMin)];
      if (!bucket) return;
      bucket.total++;
      if (log.level === 'ERROR') bucket.errors++;
    });

    // Deploy correlation: use the known deploy minute if given, otherwise
    // infer the change point that maximises the error-rate jump.
    function errorRate(fromMin, toMin) {
      var tot = 0, err = 0;
      logs.forEach(function (log) {
        if (log.tsMin >= fromMin && log.tsMin < toMin) {
          tot++; if (log.level === 'ERROR') err++;
        }
      });
      return tot ? err / tot : 0;
    }
    var split = (opts.deployAtMin == null ? NaN : num(opts.deployAtMin, NaN));
    if (!Number.isFinite(split)) {
      var bestJump = -Infinity;
      split = Math.floor(maxMin / 2);
      for (var s = 20; s <= maxMin - 20; s += 2) {
        var jump = errorRate(s, maxMin + 1) - errorRate(0, s);
        if (jump > bestJump) { bestJump = jump; split = s; }
      }
    }
    var before = errorRate(0, split);
    var after = errorRate(split, maxMin + 1);
    var ratio = before > 0 ? after / before : (after > 0 ? 99 : 1);
    var verdict = ratio > 1.5
      ? 'Error rate jumped ' + round(ratio, 1) + 'x after minute ' + split +
        ' — strongly correlated with the deploy; roll back or hotfix.'
      : 'No significant error-rate change around minute ' + split +
        ' (ratio ' + round(ratio, 2) + 'x); look elsewhere for the cause.';

    return {
      templates: templates,
      errorRanking: errorRanking,
      volumeByMinute: volumeByMinute,
      deployCorrelation: {
        deployAtMin: split,
        beforeErrorRate: round(before, 4),
        afterErrorRate: round(after, 4),
        ratio: round(ratio, 2),
        verdict: verdict
      }
    };
  }

  /* ------------------------------------------------------------------ */
  /* Distributed trace generation + critical-path analysis               */
  /* ------------------------------------------------------------------ */

  function generateTrace(opts) {
    opts = opts || {};
    var seed = Math.round(num(opts.seed, 42));
    var scenario = opts.scenario || 'slow-checkout';
    var rng = mulberry32(seed * 3266489917 + hashStr(scenario));
    function jitter(base, spread) { return Math.max(1, Math.round(base * (1 + (rng() - 0.5) * spread))); }

    // Span durations (ms) per scenario; the bottleneck differs by scenario.
    var d = {
      auth: jitter(28, 0.4), cache: jitter(6, 0.5), inventory: jitter(55, 0.4),
      ordersDb: jitter(45, 0.4), payments: jitter(160, 0.3),
      paymentsDb: jitter(60, 0.4), notifications: jitter(35, 0.5)
    };
    var errors = {};
    if (scenario === 'slow-checkout') d.paymentsDb = jitter(1450, 0.25); // lock wait
    if (scenario === 'cache-miss-storm') { d.cache = jitter(420, 0.3); d.inventory = jitter(780, 0.3); }
    if (scenario === 'payment-errors') { d.payments = jitter(2100, 0.2); errors.payments = true; errors.paymentsDb = true; }
    if (scenario === 'db-saturation') { d.ordersDb = jitter(980, 0.3); d.paymentsDb = jitter(860, 0.3); }

    var spans = [];
    var nextId = 1;
    function span(parentId, service, operation, startMs, durationMs, error) {
      var s = {
        id: 'span-' + (nextId++), parentId: parentId, service: service,
        operation: operation, startMs: Math.round(startMs),
        durationMs: Math.round(durationMs), error: !!error, depth: 0
      };
      spans.push(s);
      return s;
    }
    // Build bottom-up timing: children laid out sequentially inside parents.
    var authDur = d.auth, cacheDur = d.cache;
    var inventoryDur = cacheDur + d.inventory + 12;
    var paymentsDur = d.paymentsDb + d.payments + 18;
    // payments and inventory run in parallel inside orders.
    var ordersDur = d.ordersDb + Math.max(paymentsDur, inventoryDur) + 30;
    var totalMs = authDur + ordersDur + 24; // notifications run async, off the critical path

    var root = span(null, 'gateway', 'POST /checkout', 0, totalMs);
    var t = 8;
    var auth = span(root.id, 'auth', 'validate-token', t, authDur); t += authDur + 4;
    var orders = span(root.id, 'orders', 'create-order', t, ordersDur);
    var ot = t + 10;
    span(orders.id, 'db', 'INSERT orders', ot, d.ordersDb); ot += d.ordersDb + 6;
    var payments = span(orders.id, 'payments', 'charge-card', ot, paymentsDur, errors.payments);
    span(payments.id, 'db', scenario === 'slow-checkout' ? 'UPDATE payments (row lock wait)' : 'UPDATE payments',
      ot + 8, d.paymentsDb, errors.paymentsDb);
    var inventory = span(orders.id, 'inventory', 'reserve-stock (parallel)', ot, inventoryDur);
    span(inventory.id, 'cache', scenario === 'cache-miss-storm' ? 'GET stock (miss storm)' : 'GET stock', ot + 5, cacheDur);
    span(root.id, 'notifications', 'send-confirmation (async, parallel)',
      t + Math.round(ordersDur * 0.55), d.notifications);
    void auth;

    var byId = {};
    spans.forEach(function (s) { byId[s.id] = s; });
    spans.forEach(function (s) {
      var depth = 0, cur = s;
      while (cur.parentId) { depth++; cur = byId[cur.parentId]; }
      s.depth = depth;
    });
    var children = {};
    spans.forEach(function (s) {
      if (s.parentId) (children[s.parentId] || (children[s.parentId] = [])).push(s);
    });

    // Critical path: from the root, always follow the child that ends last.
    var criticalPath = [];
    var cur = root;
    while (cur) {
      criticalPath.push(cur.id);
      var kids = children[cur.id] || [];
      if (!kids.length) break;
      cur = kids.reduce(function (a, b) {
        return (b.startMs + b.durationMs) > (a.startMs + a.durationMs) ? b : a;
      });
    }

    // Bottleneck = largest self-time (duration minus children).
    var bottleneck = null;
    spans.forEach(function (s) {
      var childMs = (children[s.id] || []).reduce(function (a, c) { return a + c.durationMs; }, 0);
      var selfMs = Math.max(0, s.durationMs - childMs);
      if (!bottleneck || selfMs > bottleneck.selfMs) {
        bottleneck = {
          service: s.service, operation: s.operation, selfMs: selfMs,
          sharePct: round(selfMs / totalMs * 100, 1)
        };
      }
    });

    // Tail percentiles from repeated simulated runs: bottleneck self-time
    // varies log-normally, the rest of the path is comparatively stable.
    var restMs = totalMs - bottleneck.selfMs;
    var totals = [];
    for (var i = 0; i < 240; i++) {
      totals.push(restMs + bottleneck.selfMs * Math.exp(gauss(rng) * 0.45));
    }
    totals.sort(function (a, b) { return a - b; });
    var percentiles = {
      p50: Math.round(quantile(totals, 0.5)),
      p95: Math.round(quantile(totals, 0.95)),
      p99: Math.round(quantile(totals, 0.99))
    };
    var tailAnalysis = 'Bottleneck: ' + bottleneck.service + ' "' + bottleneck.operation +
      '" contributes ' + bottleneck.selfMs + 'ms self-time (' + bottleneck.sharePct +
      '% of the ' + totalMs + 'ms trace). Simulated tail: p50 ' + percentiles.p50 +
      'ms, p95 ' + percentiles.p95 + 'ms, p99 ' + percentiles.p99 + 'ms — the p99/p50 ratio of ' +
      round(percentiles.p99 / Math.max(1, percentiles.p50), 1) +
      'x is driven almost entirely by variance in that one span, so optimising elsewhere will not move the tail.';

    return {
      scenario: scenario, spans: spans, totalMs: totalMs,
      criticalPath: criticalPath, bottleneck: bottleneck,
      percentiles: percentiles, tailAnalysis: tailAnalysis
    };
  }

  /* ------------------------------------------------------------------ */
  /* Export                                                              */
  /* ------------------------------------------------------------------ */

  var api = {
    DISCLAIMER: DISCLAIMER,
    mulberry32: mulberry32,
    AGENTS: AGENTS,
    SCENARIOS: SCENARIOS,
    RUNBOOKS: RUNBOOKS,
    TOOLS: TOOLS,
    runIncident: runIncident,
    ragQuery: ragQuery,
    generateSeasonalSeries: generateSeasonalSeries,
    detectAnomalies: detectAnomalies,
    holtWinters: holtWinters,
    generateLogs: generateLogs,
    mineLogTemplates: mineLogTemplates,
    generateTrace: generateTrace,
    remediationPlaybook: remediationPlaybook,
    evaluateAgents: evaluateAgents
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.AegisAI = api;
})(typeof window !== 'undefined' ? window : globalThis);
