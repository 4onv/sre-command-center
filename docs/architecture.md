# AegisOps Architecture

AegisOps is an SRE command center: a static console for exploring SLOs,
deployment policy, topology, and chaos impact, backed by a small API that
exposes the same calculations to automation. It is built to demonstrate —
and actually use — a production-shaped platform: GitOps delivery,
policy-as-code, multi-cloud IaC, and SLO-based alerting.

Author: Subhasis Nanda ([@Subhasis0007](https://github.com/Subhasis0007))

## System diagram

```mermaid
flowchart TB
    subgraph users["Users"]
        browser["Browser<br/>(SRE / platform engineer)"]
    end

    subgraph edge["Edge"]
        pages["GitHub Pages<br/>static console<br/>index.html · app.js · calculators.js"]
        apim["Azure API Management<br/>(rate limit, auth, versioning)"]
        ingress["Ingress / ALB<br/>TLS termination"]
    end

    subgraph aks["AKS (primary) — or EKS (secondary)"]
        argocd["ArgoCD<br/>GitOps sync"]
        api["AegisOps API pods<br/>FastAPI · HPA 3–10<br/>non-root · read-only FS"]
        prom["Prometheus<br/>burn-rate rules"]
        graf["Grafana<br/>SLO dashboard"]
        kyverno["Kyverno<br/>admission policy"]
    end

    subgraph azure["Azure platform services"]
        acr["ACR<br/>images (AcrPull via identity)"]
        kv["Key Vault<br/>secrets via CSI + workload identity"]
        law["Log Analytics<br/>Container Insights"]
    end

    subgraph delivery["Delivery"]
        gh["GitHub<br/>repo = source of truth"]
        ci["CI: GitHub Actions + Azure Pipelines<br/>test · build · Trivy scan"]
    end

    browser --> pages
    browser --> apim --> ingress --> api
    gh --> ci --> acr
    ci -->|"bump image.tag in values.yaml"| gh
    gh --> argocd -->|"sync Helm chart"| api
    kyverno -.->|"admit / deny"| api
    acr -.->|"image pull"| api
    kv -.->|"mounted secrets"| api
    api -->|"JSON logs + metrics"| law
    prom --> graf
    api -.->|"scraped"| prom
```

## Components

| Component | Tech | Responsibility |
|---|---|---|
| Console | Static HTML/JS (`index.html`, `app.js`, `calculators.js`, `platform.js`) | Interactive SLO/policy/chaos/topology exploration; zero backend required |
| API | FastAPI (`backend/main.py`) | Same calculations as an API; stateless, no external calls |
| Delivery | GitHub Actions (CI + Pages), Azure Pipelines (build/scan/deploy), ArgoCD (GitOps) | Test → build → scan → approve → sync |
| Platform (Azure) | AKS, ACR, Key Vault, Log Analytics, APIM — Terraform or Bicep | Primary cloud |
| Platform (AWS) | EKS, ECR, VPC, CloudWatch — Terraform | Secondary cloud; same Helm chart |
| Policy | Kyverno (admission) mirrored by `POST /api/v1/policy/evaluate` | Pinned images, non-root, probes, limits, … |
| Observability | Prometheus rules + Grafana dashboard; JSON logs | Burn-rate paging, SLO dashboard |

## Data flow

1. **Console**: served as static files; all calculations run client-side,
   so it works offline and costs nothing to host.
2. **API calls**: browser/automation → APIM (auth, throttling, API
   versioning) → ingress → API pods. Requests are pure functions of their
   body; responses carry `x-request-id` for log correlation.
3. **Deployments**: merge to `main` → CI tests/builds/scans → image pushed
   to ACR with an immutable tag → tag bumped in
   `deploy/helm/aegisops/values.yaml` → ArgoCD syncs (prune + selfHeal).
   Azure Pipelines offers the same path with an environment approval gate
   for teams that require one.
4. **Telemetry**: pods emit JSON logs to stdout → Container Insights →
   Log Analytics; Prometheus scrapes HTTP + kube-state-metrics → recording
   rules compute error ratios → burn-rate alerts page/ticket → Grafana
   shows budget health.

## Scaling

- **API**: stateless → horizontal. HPA scales 3→10 pods on CPU/memory;
  topology-spread + pod anti-affinity keep replicas across nodes/zones;
  namespace ResourceQuota caps the blast radius of a runaway scale-out.
- **Cluster**: AKS user pool autoscales 2→6 nodes (EKS node group 2→5);
  system pool is tainted for platform add-ons only.
- **Console**: static files on a CDN — effectively infinite scale.
- **Bottlenecks to watch**: APIM Developer SKU (single unit, no SLA —
  upgrade for prod), NAT gateway throughput on AWS, Log Analytics
  ingestion cost at high log volume.

## Failure modes

| Failure | Detection | Mitigation / behaviour |
|---|---|---|
| Pod crash / bad deploy | Readiness fails; crashloop alert; burn-rate page | Rolling update `maxUnavailable: 0`; Helm `--atomic` / ArgoCD rollback; ≥3 replicas |
| Node loss | Node NotReady; replicas unavailable alert | Pods reschedule across zones (spread constraints); cluster autoscaler replaces capacity |
| AZ failure | Zone-wide pod loss | 3-AZ node pools + zone topology spread; see `docs/chaos-experiments.md` |
| Registry unavailable | ImagePullBackOff on new pods | Running pods unaffected; pinned tags already pulled on nodes; ACR geo-replication (Premium) for prod |
| Key Vault unavailable | CSI mount failures on pod start | Running pods keep mounted secrets; rotation retries; API itself needs no secrets today |
| APIM / ingress down | Edge 5xx; availability burn | Console still works (static); direct ingress path as fallback; APIM StandardV2/Premium for HA |
| Error budget exhausted | Burn-rate alerts (14.4×/6× page) | Release freeze policy; runbook RB-1 |
| Config drift (manual kubectl edit) | ArgoCD OutOfSync | selfHeal reverts to Git state |
| Policy-violating deploy | Kyverno admission deny | Blocked before it runs; policy API scores specs pre-merge |

## Design principles

- **Git is the source of truth** — cluster state is derived, never edited
  by hand ([ADR-0001](adr/0001-gitops-argocd.md)).
- **Azure primary, portable by construction** — the workload is a Helm
  chart; cloud specifics live in IaC, not app code
  ([ADR-0002](adr/0002-multi-cloud-azure-primary.md)).
- **Policy as code, checked twice** — admission control in the cluster,
  the same rules as an API for pre-merge feedback
  ([ADR-0003](adr/0003-policy-as-code-kyverno.md)).
- **Honest templates** — sample topology/metrics are labelled as sample
  data everywhere they appear; nothing pretends to be live telemetry.
