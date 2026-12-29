# Aegis — SLO-Driven Self-Healing Kubernetes Platform

> Design doc. The pitch in one line: **services emit RED metrics →
> Prometheus recording rules compute multi-window burn rate → alert →
> controller evaluates policy (blast radius, error budget, freeze
> windows, flap damping) → automated action (reset / restart /
> rollback) → verification probe → audit log + postmortem timeline.**

## 1. System overview

```
            ┌────────────┐   /api/*    ┌──────────┐
 clients ──▶│  gateway   │────────────▶│  orders  │──┐
            │ SLO engine │             ├──────────┤  │ /metrics
            │ /status    │────────────▶│ payments │──┤ (RED)
            │ /alerts    │             ├──────────┤  │
            └─────┬──────┘             │inventory │──┘
                  │ budget             └────┬─────┘
                  ▼                         │ /health + chaos state
            ┌────────────┐            ┌─────▼──────┐
            │ Prometheus │◀── scrape ─│ controller │ policy engine
            │ recording  │            │ audit log  │ reset/restart/
            │ rules      │            └────────────┘ rollback + verify
            └─────┬──────┘
                  ▼
            Alertmanager ──▶ page / ticket        Grafana (RED/SLO)
            Argo Rollouts AnalysisTemplate ──▶ canary abort on burn
```

Components (all real, zero-dependency Node services):

| Component | Responsibility |
|---|---|
| orders / payments / inventory | Business APIs; `/health`, `/ready`, Prometheus `/metrics` (RED), chaos endpoints |
| gateway | Routing, aggregate health, SLO/error-budget engine polling real `/metrics`, `/alerts`, chaos proxy, live dashboard |
| controller | Policy-gated remediation, verification probes, incidents, audit log, postmortems |
| Prometheus | Recording rules (error ratio + burn rate 5m/30m/1h/6h), multi-window alerts |
| Alertmanager | Page vs ticket routing, inhibition (down suppresses burn) |
| Grafana | Provisioned RED/SLO/burn/budget dashboard |
| Argo Rollouts | Canary steps gated by AnalysisTemplate on burn rate |

## 2. The core loop, precisely

1. **Emit**: every business request increments
   `http_requests_total{service,route,status}` and duration sums.
   Chaos faults (latency/error injection, process kill) are first-class
   endpoints so drills exercise the identical path as real faults.
2. **Compute**: recording rules derive error ratio and burn rate
   (`error_ratio / 0.001` for a 99.9% target) over 5m/30m/1h/6h.
   The gateway SLO engine computes the same quantities dependency-free
   for local runs and exposes budget remaining as a gauge.
3. **Alert**: multi-window, multi-burn-rate (Google SRE workbook):
   page at 14.4x (1h+5m), ticket at 6x (6h+30m), with a traffic floor
   so low-volume noise cannot page.
4. **Decide**: controller policy (pure, unit-tested):
   - *Blast radius*: max concurrent remediations + max % of fleet;
     beyond cap → page human, do not act.
   - *Freeze windows*: non-critical actions deferred; down-service
     restart still allowed (availability > freeze discipline).
   - *Error budget*: budget <10% escalates reset → rollback.
   - *Flap damping*: ≥5 actions/hour/service → page human.
5. **Act**: reset fault (config rollback), restart (Docker API in
   Compose; liveness probe in k8s), rollback (reset+restart locally;
   Argo Rollouts abort in k8s).
6. **Verify**: health green **and** chaos cleared, polled up to 30s;
   incident only resolves on verified recovery.
7. **Record**: every decision/action/resolution in the audit log
   (JSONL + `/audit`); per-incident postmortem markdown generated
   from the timeline (`/incidents/:id/postmortem`). Transient
   outages that self-recover are still recorded.

## 3. Design tradeoffs

- **Zero-dependency services** vs framework: no npm supply chain,
  identical behavior local/Compose/k8s, tiny images. Cost: hand-rolled
  routing/metrics — acceptable at this scale, would adopt
  prom-client + Fastify past ~10 services.
- **Pull-based metrics (Prometheus)** vs push: pull gives free
  liveness (`up`), backpressure, and service discovery via k8s SD.
  Cost: short-lived jobs need Pushgateway — none here.
- **Controller polling health** vs operator/CRD watch: polling is
  simple, environment-agnostic (Compose has no API server), and the
  1s interval is fine for minute-scale SLOs. Cost: no event-driven
  reaction, O(n) polls. At scale this becomes a k8s operator with
  informers (see §5); the policy engine carries over unchanged.
- **Leader-elected controller** (2 replicas, Redis lease): only the
  lease holder remediates; atomic Redis lease acquisition allocates a
  monotonically increasing fencing token, with compare-and-renew
  heartbeats and graceful release on SIGTERM. A configured Redis
  outage fails closed: both followers and leaders refuse local election.
  A monotonic local deadline denies work if the controller stalls
  beyond its last acknowledged lease, even before its heartbeat runs.
  After crash, takeover requires lease expiry (15s default) and a
  successful follower heartbeat. Downstream fencing adds protection:
  mutating chaos calls carry `x-aegis-fencing-token`, services keep
  a shared high-water mark and reject stale ex-leader actions with
  409 without executing them. Followers serve reads from the
  Redis-backed incident/audit store (same history as the leader,
  survives takeover; new leader hydrates audit for flap damping and
  resumes the latest unresolved incident per service). Recovery requires
  fresh observations after takeover; a healthy service can close the
  original incident without a second corrective action. If Redis cannot
  supply authoritative incident history at acquisition, the controller
  reports `incidentStateReady: false` and waits instead of mutating
  services or inventing incident history from fallback memory. A real Redis
  CI drill kills the controller after the reset but before verification,
  asserts the same incident resolves under a higher fencing token, and
  checks a separate synthetic charge. The lab uses a shortened lease; it
  is not a production MTTR benchmark. A separate real Redis CI drill
  denies both clients a connection, verifies neither self-elects from
  fallback memory, restores connectivity and verifies increasing terms.
  These are not guarantees of exactly-once side effects: a request
  admitted before expiry may still complete, and the shared fencing
  counter requires durable Redis state.
  Without Redis election is process-local and replicas MUST stay
  at 1 (startup logs this loudly). Managed Redis: `rediss://` TLS
  (+ optional mTLS via REDIS_TLS_*). Next: shard leaders by namespace.
- **Shared SLO snapshots + sliding-window rate limiting**: gateway
  replicas publish computed SLO/alert snapshots to Redis and serve
  the freshest one, so every replica answers identically; rate
  limits are a Redis sorted-set sliding log (Lua prune+count+admit,
  atomic across replicas) — no fixed-window boundary burst.
- **OIDC-ready auth**: static token (break-glass) or JWT — HS256
  secret or RS256 against issuer JWKS with rotation refetch, alg
  allowlist, exp/iss/aud/scope validation. Set OIDC_* env to turn
  on real SSO (Entra ID/Google) with no code change.
- **Tracing + OTLP export**: W3C traceparent propagated gateway ->
  services -> controller remediation; spans export via OTLP/HTTP
  JSON when OTEL_EXPORTER_OTLP_ENDPOINT is set (batched, bounded
  drop-oldest queue, failure drops batch — telemetry never blocks
  the request path) and always log with trace_id/span_id.
- **Docker socket in Compose**: enables real container restart
  locally. It is root-equivalent — demo-only, documented in the
  compose file. In k8s this is replaced by probes + RBAC-scoped API.
- **State**: incidents/audit/SLO/rate-limits/leader+fencing live in
  Redis (retention-capped); orders/payments/stock remain in-memory
  demo data. Production: Postgres for business data, audit stream
  shipped to append-only storage (S3/Object Lock), incidents synced
  to the paging system of record.
- **Chaos endpoints in the service** vs external fault injection
  (Litmus/Chaos Mesh): in-process chaos is deterministic and testable
  in CI without cluster privileges. Production drills should also run
  node/AZ-level chaos externally; the detection/remediation path is
  the same.

## 4. Failure modes

| Failure | Detection | Automated response | Residual risk |
|---|---|---|---|
| Bad deploy (error spike) | Fast-burn alert; canary analysis | Rollouts abort; controller rollback if budget critical | Errors during detection window burn budget |
| Process crash / kill | `up==0`, health poll | Restart policy / liveness; controller verifies; transient incident audited | CrashLoop if root cause persists → flap damping pages human |
| Latency fault (slow dep) | Chaos gauge; duration metrics; burn via timeouts | Reset fault; HPA scales gateway | p95 SLO not yet alerted separately — add latency burn |
| Controller leader down | `aegis_leader` gauge flips on follower | Follower takes lease within 15s; alerts still page humans | Brief automation pause during takeover; incident/audit history is Redis-backed so follower reads stay trustworthy |
| Prometheus down | Scrape gaps; gateway SLO engine still computes locally | Alertmanager dead-man's switch (add Watchdog alert) | Burn alerts blind; controller health path still works |
| Alert storm (fleet-wide fault) | Many firing alerts | Inhibition rules; blast-radius cap stops automation cascade | Human must declare incident; automation intentionally stands down |
| Clock skew / freeze misconfig | Policy reason in audit log | Freeze never blocks down-service restart | Wrong freeze window defers resets — audit makes it visible |
| Metrics cardinality explosion | Prometheus head series growth | Route labels are templated (`/orders/:id`), never raw IDs | New route with raw IDs would blow up series — lint in CI |

## 5. Scaling limits — what breaks at 1,000 services

1. **Polling controller**: 1,000 services × 1s health polls = 1,000
   req/s of pure overhead and a thundering herd on recovery.
   → Shard controllers by namespace/team; move to k8s informers
   (watch, not poll) + workqueue with rate limiting and jitter.
2. **Prometheus single instance**: 1,000 services × ~50 series =
   50k+ series per replica set, recording-rule evaluation over 6h
   windows gets expensive. → Thanos/Cortex/Mimir with recording
   rules at the query layer, federation per cluster, downsampling.
3. **Burn-rate alert cardinality**: per-service multi-window alerts
   = 1,000s of alert instances; Alertmanager grouping/inhibition
   must be hierarchical (team → service) or on-call drowns.
   → SLOs defined per user journey, not per microservice; services
   inherit journey SLOs.
4. **Policy blast radius**: a global cap of 1 is absurd at 1,000
   services; caps must be per-domain with a global circuit breaker
   (e.g. >5% fleet unhealthy = stop all automation, declare major
   incident — correlated failure means automation assumptions break).
5. **Audit/incident storage**: Redis-backed with retention caps +
   JSONL. → Ship audit stream to append-only event store (S3/Object
   Lock), incident API backed by DB, legal hold.
6. **Gateway as choke point**: single gateway tier becomes the
   availability ceiling. → Per-domain gateways / service mesh
   (Envoy) with SLO telemetry at the mesh layer.
7. **Chaos blast radius in prod**: in-process chaos endpoints must be
   auth-gated, audited, and disabled by default outside drills;
   external chaos (Chaos Mesh) with namespace-scoped RBAC.
8. **Config sprawl**: freeze windows, budgets, thresholds per service
   need a config service with versioning + review, not env vars.

## 6. What is real vs template (honest labels)

- **Real and tested locally**: services, gateway, SLO engine, chaos,
  controller policy + remediation + verification, audit/postmortem,
  load generators, local integration test, policy unit tests.
- **Real, validated by tooling, exercised in CI**: Docker Compose
  stack (incl. Prometheus/Alertmanager/Grafana provisioning),
  Helm chart (lint/template), k8s manifests (client dry-run),
  kind end-to-end job, recording/alert rules (promtool-style YAML +
  live query in compose CI).
- **Template / needs a real cluster**: Argo Rollouts canary +
  AnalysisTemplate (requires Rollouts controller + in-cluster
  Prometheus), Terraform Azure/AWS (fmt/validate; not applied),
  Grafana dashboard (provisioned; visual check needs running stack).

## 7. Interview talking points

- Why multi-window burn rate beats static error-rate thresholds
  (detection time vs false positives, budget math).
- Why automation needs policy gates (blast radius, freeze, flap
  damping) — the 2021-era lesson that auto-remediation without
  guardrails turns incidents into outages.
- Verification probes: "action taken" ≠ "recovered"; incidents close
  on evidence.
- Audit-first automation: every automated decision reconstructable.

### Remediation storm guard

The controller admits one policy polling pass at a time and reserves the
remediation slot before asynchronous coordination. A slow SLO query cannot
cause overlapping decision passes. The shared cooldown is acquired atomically
before claiming an attempt; a denied cooldown does not consume the retry.
Configured Redis failure defers mutation rather than trusting isolated fallback
state. Fenced reset requests still carry the controller lease token.

Verification only reads health; two consecutive healthy observations are
required to resolve the incident. A failed verification returns through policy
before any new mutation. Per-service hourly action policy is configurable
with `MAX_ACTIONS_PER_HOUR` (default 5); the existing shared audit retention
must cover the action history. `VERIFY_INTERVAL_MS` (default 1000),
`VERIFY_TIMEOUT_MS` (default 30000), and `ACTION_COOLDOWN_MS` (default 30000)
bound retries. An operator recovery can resolve a paged or deferred incident
without another write.

The new `aegis_controller_skipped_ticks_total`,
`aegis_verification_failures_total`, and `aegis_active_remediations`
metrics expose local controller saturation and verification outcomes.
