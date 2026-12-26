# AegisOps — SRE Command Center

An extremely complex, end-to-end DevOps/SRE platform you can actually run:
a live interactive simulation of a production microservices platform, a
FastAPI backend, Terraform for **Azure and AWS**, Bicep, Helm + Argo CD
GitOps, policy-as-code, chaos engineering, Prometheus/Grafana observability,
dual CI/CD (GitHub Actions **and** Azure DevOps), ADRs, runbooks and a threat
model — built by **Subhasis Nanda**, Multi-Cloud DevOps Engineer (Azure + AWS)
/ SRE, AZ-400 certified, Bengaluru.

**Live demo:** https://subhasis0007.github.io/sre-command-center/

> **Honesty note:** the live UI is hosted free on GitHub Pages and every
> simulation runs locally in your browser with deterministic, unit-tested
> logic. The Terraform/Bicep/Helm/Argo CD files are complete, deployable
> templates for provisioning the same platform on AKS/EKS — they are **not**
> currently provisioned in a paid cloud account. Cost figures are labelled
> estimates from documented unit-price constants, not live cloud quotes.

## Interactive modules (live UI)

| # | Module | What it does |
|---|--------|--------------|
| 1 | SLO & Error Budget | Allowed downtime, budget burn, achieved SLO, MTTR, SRE Workbook multi-window burn-rate alerts |
| 2 | Kubernetes Rightsizing | Requests vs allocatable, headroom, recommended requests/nodes, cost impact, warnings |
| 3 | CI/CD Pipeline Visualizer | Toggle stages → diagram + generated **GitHub Actions** and **Azure DevOps** YAML |
| 4 | Incident Runbook Generator | Severity + symptoms → structured runbook, copy/download Markdown |
| 5 | Topology & Cascading Failure | 8 services (api-gateway, orders, payments, inventory, auth, notifications, search, worker), dependency graph, tick simulation, blast radius |
| 6 | Chaos Engineering Lab | Pod kill, AZ failure, latency, packet loss, DB failover, noisy neighbor → detection/mitigation/recovery timeline, SLO budget impact |
| 7 | HPA Autoscaling Simulator | Traffic curve → replica timeline with scale-down stabilization window, CPU, cost, scale events |
| 8 | GitOps Reconciliation | Desired vs live drift (Argo CD style), sync waves, health/sync status, generated Argo CD Application YAML |
| 9 | Policy-as-Code Engine | 13 OPA/Kyverno-style rules over a deployment spec → weighted score, remediation, generated Kyverno ClusterPolicy |
| 10 | Multi-Cloud Cost Optimizer | Azure (AKS/APIM/ACR/Log Analytics) vs AWS (EKS/ALB/ECR/CloudWatch) line items, recommendation, savings levers |
| 11 | Incident Commander | Alert storm → dedupe/grouping, probable-root-cause ranking, escalation policy, generated postmortem |

All logic lives in pure functions (`calculators.js`, `platform.js`) shared by
the UI and the test suite — no DOM code in the engine, no CDN, no tracking,
works from `file://`.

## Platform depth in this repo

- **`backend/`** — FastAPI service (`/healthz`, `/readyz`, topology, SLO,
  policy evaluation, chaos estimate, metrics summary), multi-stage non-root
  Dockerfile with healthcheck, pytest suite.
- **`infra/terraform/azure/`** — AKS (system + autoscaling user pools, 3 AZs,
  Azure CNI, workload identity, Container Insights), ACR, Key Vault,
  Log Analytics, APIM, `AcrPull` role assignment.
- **`infra/terraform/aws/`** — VPC (public/private, 2 AZs), EKS + managed node
  group, ECR (immutable, scan-on-push), KMS secrets encryption, CloudWatch.
- **`infra/bicep/`** — the Azure stack as Bicep + parameters file.
- **`deploy/helm/aegisops/`** — hardened chart: non-root, read-only rootfs,
  drop ALL capabilities, seccomp, probes, HPA (autoscaling/v2), ingress,
  default-deny NetworkPolicy, topology spread.
- **`deploy/argocd/` + `deploy/k8s/`** — Argo CD Application (automated sync,
  prune, self-heal, retry/backoff) and namespace guardrails (PSS, quota).
- **`pipelines/azure-pipelines.yml`** — Test → Build/push ACR → Trivy scan →
  Helm deploy behind environment approval.
- **`.github/workflows/`** — `ci.yml` (JS + Python tests, YAML/JSON lint,
  Docker build + smoke test, Helm lint/template) and `deploy.yml`
  (tests → GitHub Pages).
- **`observability/`** — Prometheus burn-rate recording/alert rules,
  Grafana dashboard JSON (10 panels).
- **`docs/`** — architecture (Mermaid), 5 runbooks mapped to alerts,
  3 ADRs (GitOps, multi-cloud, policy-as-code), STRIDE threat model,
  chaos game-day plan with abort criteria.

## Architecture

```
Developers ──► GitHub Actions / Azure DevOps ──► ACR / ECR ──► Argo CD ──► AKS / EKS
     (lint · test · SAST · Trivy scan)              (GitOps sync, waves, self-heal)
Users ──► APIM / ALB (auth, rate limits, TLS) ──► api-gateway ──► orders ──► payments
                                                              ├─► inventory ──► search
                                                              └─► notifications / worker
Key Vault / KMS (secrets) · Prometheus + Grafana (SLO/burn rate) · Log Analytics / CloudWatch
Kyverno policy gate · HPA autoscaling · NetworkPolicy default-deny
```

See [docs/architecture.md](docs/architecture.md) for the full diagram,
data flow, scaling model and failure-mode table.

## Run locally

```bash
git clone https://github.com/Subhasis0007/sre-command-center.git
cd sre-command-center

# Static UI (no build step)
python3 -m http.server 8000        # http://localhost:8000

# Unit tests — JS engine (Node 18+)
node --test tests/*.test.mjs       # 38 tests

# Backend API
cd backend && pip install -r requirements.txt
uvicorn main:app --reload          # http://localhost:8000/docs
pytest -q                          # 10 tests

# Backend in Docker
docker build -t aegisops-api backend/
docker run -p 8000:8000 aegisops-api
```

## Deploy the platform (templates)

```bash
# Azure
cd infra/terraform/azure && terraform init && terraform plan
# AWS
cd infra/terraform/aws && terraform init && terraform plan
# Kubernetes (either cloud)
helm upgrade --install aegisops deploy/helm/aegisops -n aegisops --create-namespace
kubectl apply -f deploy/argocd/application.yaml   # GitOps takes over
```

Review variables, SKUs and costs first — APIM Developer and NAT gateways are
the usual surprise line items; both are called out in the module READMEs.

## CI/CD

- **GitHub Actions `ci.yml`** — JS tests, Python compile + pytest, YAML/JSON
  lint, Docker build with live `/healthz` smoke test, Helm lint + template.
- **GitHub Actions `deploy.yml`** — tests, then GitHub Pages publish
  (Settings → Pages → Source: GitHub Actions).
- **Azure DevOps `pipelines/azure-pipelines.yml`** — the same delivery flow
  for Azure: test, build/push to ACR, Trivy gate, approved Helm deploy to AKS.

## Repo map

```
sre-command-center/
├── index.html · styles.css          # AegisOps UI shell + theme
├── calculators.js · app.js          # SLO / rightsizing / pipeline / runbook
├── platform.js · platform-ui.js     # topology, chaos, HPA, GitOps, policy,
│                                    #   multi-cloud cost, incident commander
├── tests/                           # 38 Node tests (both engines)
├── backend/                         # FastAPI + Dockerfile + pytest
├── infra/terraform/{azure,aws}/     # AKS/APIM/ACR/KV · EKS/ECR/VPC
├── infra/bicep/                     # Azure stack as Bicep
├── deploy/helm/aegisops/            # hardened Helm chart
├── deploy/argocd/ · deploy/k8s/     # GitOps app + namespace guardrails
├── pipelines/azure-pipelines.yml    # Azure DevOps delivery pipeline
├── .github/workflows/{ci,deploy}.yml
├── observability/                   # Prometheus rules + Grafana dashboard
└── docs/                            # architecture, runbooks, ADRs,
                                     #   threat model, chaos game days
```

## Author

- **Subhasis Nanda** — Multi-Cloud DevOps (Azure + AWS) · SRE · AZ-400
- GitHub: https://github.com/Subhasis0007
- LinkedIn: https://www.linkedin.com/in/subhasis-n-278524190

## License

MIT — see [LICENSE](LICENSE).
