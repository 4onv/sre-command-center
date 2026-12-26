# AegisOps Runbooks

On-call procedures for the alerts in
[`observability/prometheus-rules.yaml`](../observability/prometheus-rules.yaml).
Each runbook: what fired, first checks, mitigation, escalation. Keep them
short enough to use at 3 a.m.; link out for depth.

General first moves for any page:

```bash
kubectl -n aegisops get pods,svc,hpa,ingress
kubectl -n aegisops rollout history deploy/aegisops
# Grafana: AegisOps — SRE Command Center (burn rate, error rate by service)
# Recent changes: git log --oneline -10  +  ArgoCD app history
```

---

## RB-1: SLO burn-rate page

**Alerts:** `AegisOpsSLOBurnRateFast` (14.4×), `AegisOpsSLOBurnRateMedium`
(6×), `AegisOpsHighErrorRateByService`.
**Meaning:** users are seeing errors fast enough to threaten the 99.9% /
30-day SLO (43.2 min budget). This is the page that matters most.

1. **Confirm impact.** Grafana burn-rate + error-rate-by-service panels:
   is one service driving it, or everything? Check APIM/ingress 5xx to
   confirm it is user-visible, not a scrape artifact.
2. **Correlate with change.** What deployed in the last hour? ArgoCD
   history + `git log`. Most fast burns are a bad deploy or a dependency.
3. **Mitigate first, diagnose second.**
   - Bad deploy → roll back: `argocd app rollback aegisops` or revert the
     image-tag commit in `values.yaml` and let ArgoCD sync.
   - Dependency down → enable fallback / shed load; check the dependency's
     own status and its runbook.
   - Traffic spike → watch HPA; raise `maxReplicas` if saturated (RB-4).
4. **Communicate.** Post in the incident channel: impact, suspected cause,
   mitigation in progress, next update time (≤30 min).
5. **After:** if budget consumed >50%, propose a release freeze until the
   burn rate recovers. File a post-incident review within 2 business days.

**Escalate** if burn continues 30 min after rollback, or the cause is
outside the platform (cloud provider, third-party API).

## RB-2: Pod CrashLoopBackOff

**Alert:** `AegisOpsPodCrashLooping` (>3 restarts / 15 min).

```bash
kubectl -n aegisops describe pod <pod>          # events: OOMKilled? probe failures?
kubectl -n aegisops logs <pod> --previous       # last words of the crashed container
kubectl -n aegisops logs <pod> --previous | tail -50
```

1. **OOMKilled** → memory limit too low or a leak. Raise
   `resources.limits.memory` in values.yaml (check Grafana memory panel
   first); file a ticket to profile.
2. **Probe failures** → app slow to start or `/healthz` broken. Check
   startup probe thresholds; verify locally with the same image tag.
3. **Config/secret missing** → `CreateContainerConfigError` or CSI mount
   errors: verify ConfigMap/Key Vault secret exists and workload-identity
   annotations are correct.
4. **Bad image** → roll back the tag (RB-1 step 3). Never `kubectl edit`
   the deployment — ArgoCD selfHeal will revert it; change Git instead.

## RB-3: Deployment not converging

**Alert:** `AegisOpsDeploymentReplicasUnavailable` (available < desired
for 10 min).

```bash
kubectl -n aegisops rollout status deploy/aegisops
kubectl -n aegisops get pods -o wide
kubectl -n aegisops describe deploy aegisops | tail -30
kubectl get nodes; kubectl -n aegisops describe resourcequota
```

1. **Pending pods** → node capacity or quota. Check cluster-autoscaler
   events; the namespace ResourceQuota may be the ceiling (by design).
2. **ImagePullBackOff** → wrong tag, or ACR/ECR permissions. Verify the
   tag exists and the kubelet identity still has `AcrPull`.
3. **Readiness never passes** → RB-2 checks; hit `/readyz` via
   port-forward to see the actual response.
4. **Stuck rollout** → `kubectl -n aegisops rollout undo deploy/aegisops`
   for immediate relief, then fix forward in Git.

## RB-4: HPA saturation

**Alert:** `AegisOpsHPASaturated` (at maxReplicas for 15 min). Ticket
severity — but it becomes RB-1 if latency/errors follow.

```bash
kubectl -n aegisops get hpa aegisops
kubectl -n aegisops top pods
```

1. Is traffic genuinely high (ingress request rate) or is one request
   type expensive? Check p95 panel and top endpoints in logs.
2. Raise `autoscaling.maxReplicas` in values.yaml **and** confirm the
   namespace ResourceQuota + node pool max can support it.
3. If CPU is low but replicas are maxed, the metric/target is wrong —
   check `targetCPUUtilizationPercentage` against actual requests.
4. Long term: load test to find the real ceiling; record it in
   `docs/chaos-experiments.md` game-day notes.

## RB-5: High latency (p95 > 500 ms)

**Alert:** `AegisOpsHighP95Latency`. Ticket severity; page if it converts
to errors (burn-rate alerts will catch that).

1. **Where?** Grafana p95-by-service: one service or all? Edge (APIM/
   ingress) latency vs pod latency separates network from app.
2. **Recent change?** Deploy, config, dependency, traffic pattern.
3. **Saturation?** CPU throttling (`container_cpu_cfs_throttled_seconds`),
   memory pressure, HPA state (RB-4), node pressure.
4. **Dependency?** The API is stateless today; if a downstream is added,
   check its latency/error panels and circuit-breaker state first.
5. Mitigations in order: scale out, roll back, shed non-critical traffic
   at APIM, raise limits. Record findings; latency budgets belong in the
   SLO review.
