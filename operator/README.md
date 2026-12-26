# AegisAI Kubernetes Operator (template)

A kopf-style operator that watches **`AegisPolicy`** custom resources
(`aegispolicies.aegisai.io`) and continuously evaluates each workload's
declared posture — image pinning, replicas, resources, security context,
probes, owner label — writing `Ready` / `Degraded` status conditions and
emitting Kubernetes Events on violations. The rules mirror the FastAPI
policy endpoint and the Kyverno admission gate, so the same posture is
checked at admission time (Kyverno), on demand (API/MCP), and
continuously (this operator).

> **Honesty note:** this is a **code-complete template, not an operator
> running in a live cluster**. No image is published; the deployment
> manifest references a placeholder registry. The reconcile logic is pure
> Python (`evaluate_policy` / `reconcile` in `aegis_operator.py`) and runs
> without kopf or a cluster — `python3 aegis_operator.py` prints a demo
> reconcile result.

## Files

| File | Purpose |
|---|---|
| `aegis_operator.py` | Reconcile logic + kopf handlers (import-guarded) |
| `crd-aegispolicy.yaml` | `AegisPolicy` CRD (apiextensions v1, OpenAPI v3 schema, status subresource, printer columns) + example instance |
| `rbac.yaml` | ServiceAccount + least-privilege ClusterRole/Binding (read CRs, patch status, emit events — no Secrets, no workload mutation) |
| `deployment.yaml` | Hardened Deployment template (non-root, read-only rootfs, drop ALL, probes, requests/limits) |

## Run it locally (against any cluster you own)

```bash
pip install kopf kubernetes
kubectl create namespace aegisai
kubectl apply -f crd-aegispolicy.yaml -f rbac.yaml
kopf run aegis_operator.py --namespace aegisai   # uses your kubeconfig
kubectl get aegispolicies -n aegisai             # READY / SCORE columns
kubectl describe aegispolicy orders -n aegisai   # conditions + events
```

## Run it in-cluster

Build an image (`python:3.12-slim`, `pip install kopf kubernetes`,
`COPY aegis_operator.py /app/`), push it to your registry, update the
image in `deployment.yaml`, then:

```bash
kubectl apply -f crd-aegispolicy.yaml -f rbac.yaml -f deployment.yaml
kubectl -n aegisai logs deploy/aegisai-operator -f
```

## Design choices

- **Report, don't mutate.** The operator never edits workloads; Kyverno
  blocks non-compliant specs at admission, the operator surfaces posture
  drift for everything already running. That keeps its RBAC tiny.
- **Status conditions, not logs.** `Ready=False` + `PolicyViolation`
  reason is machine-readable for dashboards, GitOps health checks
  (Argo CD custom health), and alerting.
- **Pure core, thin handlers.** `reconcile(spec, name, namespace)` returns
  the status patch and events; kopf handlers only apply them. The core is
  testable in CI with no cluster.
- **Production is stricter.** `environment: production` requires ≥3
  replicas; other environments ≥2.
