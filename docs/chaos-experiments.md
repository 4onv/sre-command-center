# Chaos Experiments & Game Days

Purpose: verify — before an incident does it for us — that AegisOps
survives the failures its architecture claims to tolerate
([`architecture.md`](architecture.md) failure modes). The console and
`POST /api/v1/chaos/estimate` provide the planning estimate; this
document is the execution plan.

## Principles

1. **Hypothesis first.** Every experiment states steady-state behaviour
   and what "pass" looks like, in numbers, before anything is broken.
2. **Smallest blast radius that proves the point.** One pod before one
   node; one node before one AZ; staging before prod.
3. **Abort criteria are pre-agreed** and anyone can call abort.
4. **Error budget is the currency.** Experiments spend budget on purpose;
   never run one when the budget is already in the red (check
   `POST /api/v1/slo` / Grafana budget panel first).
5. **Findings become tickets** with owners, or the game day was theatre.

## Steady state (baseline)

- Availability ≥ 99.9% over rolling 30 days; burn rate (1h) < 1×.
- p95 latency < 500 ms; error rate < 0.1%.
- ≥3 API replicas Ready, spread across ≥2 zones.
- HPA between min and max, not saturated.

## Experiment catalogue

### EXP-1: Pod kill
- **Fault:** delete one API pod (`kubectl -n aegisops delete pod <pod>`),
  later automate with Chaos Mesh / Litmus PodChaos.
- **Hypothesis:** replacement pod Ready < 2 min; zero user-visible 5xx
  (readiness gates traffic, 2+ replicas absorb load); no burn-rate alert.
- **Estimate:** `{"fault":"pod-kill","target_service":"orders",...}` via
  the chaos API as a planning sanity check.

### EXP-2: Node drain
- **Fault:** `kubectl drain <node> --ignore-daemonsets` during business
  hours in staging.
- **Hypothesis:** pods reschedule within 8 min; PDB/topology spread keep
  ≥2 replicas Ready throughout; cluster autoscaler adds capacity if
  needed; p95 stays < 500 ms.

### EXP-3: AZ failure (staging only, scheduled)
- **Fault:** cordon + drain all nodes in one zone (simulated AZ loss).
- **Hypothesis:** service stays up on the remaining zones at reduced
  capacity; HPA scales out; error budget spend < 10% of monthly budget;
  recovery (uncordon) rebalances without manual pod deletion.
- **Note:** the estimator flags AZ failure as non-self-healing/high risk —
  that is exactly why it is rehearsed in staging first.

### EXP-4: Latency injection
- **Fault:** add 300 ms latency to API pods (Chaos Mesh NetworkChaos /
  `tc netem` in staging).
- **Hypothesis:** p95 alert (RB-5) fires within 10 min; no cascading
  retries/timeouts; burn-rate page does **not** fire (latency ≠ errors).

### EXP-5: Dependency outage (future)
- **Fault:** block egress to a downstream dependency via NetworkPolicy.
- **Hypothesis:** circuit breaker / fallback engages; error rate stays
  bounded; runbook steps restore service. (The API is stateless today —
  this experiment activates when the first real dependency lands.)

### EXP-6: Bad deploy rollback drill
- **Fault:** deploy an image with a broken `/readyz` to staging.
- **Hypothesis:** rollout stalls safely (`maxUnavailable: 0`), old pods
  keep serving, ArgoCD/Helm rollback restores in < 5 min, alert RB-3
  fires. This is the most likely real incident — drill it most.

## Abort criteria (any one aborts the experiment)

- Burn-rate **page** alert fires (14.4× or 6×) — see
  `observability/prometheus-rules.yaml`.
- Customer-facing error rate > 2× baseline for 5 minutes.
- A second, unrelated incident is declared.
- The experiment escapes its intended blast radius (wrong namespace,
  wrong cluster, staging/prod confusion).
- On-call or experiment lead calls abort — no debate during the event.

**Abort action:** stop the fault immediately (delete Chaos Mesh/Litmus
resources, uncordon nodes, revert NetworkPolicy), confirm steady state
on Grafana, then debrief. Rollback commands are written down *before*
the experiment starts.

## Game day plan (half day, quarterly)

| Time | Activity |
|---|---|
| 0:00 | Brief: hypotheses, blast radius, abort criteria, roles (lead, operator, observer/scribe, comms) |
| 0:30 | Baseline check: SLO/budget, dashboard, alert routing test |
| 0:45 | EXP-1 pod kill → observe → debrief (15 min) |
| 1:15 | EXP-6 bad deploy rollback drill → debrief |
| 2:00 | Break |
| 2:15 | EXP-2 node drain (staging) → debrief |
| 3:00 | EXP-4 latency injection → verify RB-5 |
| 3:45 | Findings review: tickets with owners + due dates; update runbooks |
| 4:00 | Close: budget spent, lessons, next game day date |

Rotate the operator role each game day — the goal is team muscle memory,
not one hero. Record results (hypothesis vs actual, budget spent,
tickets filed) in the repo or wiki within 2 business days.
