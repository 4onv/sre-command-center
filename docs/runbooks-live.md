# Aegis Live Runbooks

For the real running system (Compose or Kubernetes). Simulation
runbooks live in `docs/runbooks.md`.

## Fast burn (AegisFastBurn — page)

Burn rate >14.4x over 1h and 5m: ~2% of monthly budget gone in an
hour if it continues. Treat as an active incident.

1. Check controller state first — automation may already be acting:
   `curl localhost:8080/incidents` and `curl localhost:8084/audit`.
2. Identify scope: Grafana "Aegis Live" → error ratio by service;
   `curl localhost:8080/slo` for budget remaining.
3. If a deploy/canary is in flight: abort it
   (`kubectl argo rollouts abort payments -n aegisops`) — do not wait
   for analysis if users are impacted.
4. If chaos/drill: reset it — `curl -X POST localhost:8080/chaos/<svc>/reset`.
5. Verify: error ratio falling for 5m, burn rate <1x, incident
   resolved in `/incidents`, postmortem generated.
6. Budget check: if budget remaining <10%, freeze non-essential
   deploys until the window recovers; tell stakeholders.

## Slow burn (AegisSlowBurn — ticket)

Burn >6x over 6h+30m. Not a page, but budget is leaking.

1. Find the top error route: Prometheus
   `topk(5, sum by (service,route) (rate(http_requests_total{status=~"5.."}[30m])))`.
2. Correlate with deploys/config changes in the last 6h.
3. File a ticket with burn graph + budget impact; fix within the
   sprint or explicitly accept the burn with product sign-off.

## Service down (AegisServiceDown — page)

1. `curl localhost:8080/status` — which service, chaos state.
2. Compose: `docker compose ps`, `docker compose logs <svc>`.
   Kubernetes: `kubectl -n aegisops get pods`, `describe pod`,
   `logs --previous` for crash reason.
3. Controller should already have an incident; if state is
   `paged_human`, read the policy reason (blast radius / flap
   damping) before acting manually.
4. Restart manually only if automation is stood down:
   `docker compose restart <svc>` /
   `kubectl -n aegisops rollout restart deploy/<svc>`.
5. Verify `/health` green and traffic succeeding; confirm incident
   resolved; attach postmortem to the incident ticket.

## Chaos drill (planned)

1. Announce window; confirm no freeze window conflicts
   (`FREEZE_WINDOWS`) unless testing freeze behavior itself.
2. Baseline load: `node tools/loadgen.mjs --rps 20 --seconds 30`
   or `k6 run tools/k6-load.js`.
3. Inject: errors `{"errorRate":1}`, latency `{"latencyMs":800}`,
   or kill `POST /chaos/<svc>/kill`.
4. Expected: burn alert fires → policy decision in audit →
   remediation → verification → resolved incident + postmortem.
5. Drill fails if: no alert in 2m, no incident, recovery unverified,
   or automation acted outside policy. File a bug, don't just retry.

## Controller paged a human (policy stand-down)

Reasons: blast-radius cap, flap damping (≥5 actions/hour), or
freeze deferral. This is automation working as designed.

1. Read `/audit` for the exact policy reason.
2. Fix root cause manually; automation resumes once the service is
   healthy or the cap clears.
3. If the cap itself is wrong for the situation, change it via env
   (`MAX_CONCURRENT_REMEDIATIONS`) with a second pair of eyes —
   never silently.

## Leader crash during remediation (dedicated lab)

CI runs the real Redis failover drill in `tools/leader-failover.mjs`.
To run locally, start a **fresh, dedicated** Redis container and never
point this drill at a shared or production cache:

```sh
docker run --rm -d --name aegis-failover-redis -p 127.0.0.1:16379:6379 redis:7.4-alpine
# Wait until docker exec aegis-failover-redis redis-cli ping returns PONG.
node tools/leader-lease.mjs
node tools/leader-failover.mjs
docker stop aegis-failover-redis
```

The drill starts isolated loopback services and two real controller processes.
It kills the first after the payment fault is cleared but before the incident
has resolved. Expected: a higher fencing token, the same incident resolved
by the follower after fresh health observations, one corrective action, then
a successful synthetic payment. A separate fault must create a distinct
incident. The drill refuses a nonempty Redis DB and never deletes cache data.

The lease drill runs actual Redis operations and injects connection failures
into both election clients. Neither may hold leadership during the partition;
after connectivity and expiry, a higher authoritative fencing term must win.
The drill also verifies an expired local deadline denies work without a
heartbeat. It uses unique disposable keys in a dedicated loopback Redis DB.
