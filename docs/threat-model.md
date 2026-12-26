# AegisOps Threat Model

Scope: the static console, the FastAPI backend, the delivery pipeline
(GitHub → CI → registry → ArgoCD → AKS/EKS), and the platform services
around them. Method: STRIDE per component, with mitigations mapped to
what is actually implemented in this repo vs. recommended next steps.
This is a lab/portfolio platform — the model is written to production
standards so the gaps are explicit, not hidden.

## Assets

| Asset | Why it matters |
|---|---|
| Source repo + CI credentials | Whoever controls these controls what deploys |
| Container images (ACR/ECR) | The artefact that runs with platform identity |
| Cloud identities (workload identity, node identity) | Keys to Key Vault / AWS APIs |
| Secrets in Key Vault | Future API keys, tokens |
| Availability / error budget | The SLO the whole platform exists to protect |
| Logs & metrics | Incident evidence; may contain request metadata |

## STRIDE analysis

| # | Category | Threat | Mitigation in this repo | Residual / next step |
|---|---|---|---|---|
| 1 | **Spoofing** | Attacker calls the API as a trusted client | APIM in front (auth policies, subscription keys/OAuth), TLS at ingress | Enable APIM OAuth/JWT validation; mTLS for service-to-service |
| 2 | Spoofing | Stolen CI token pushes a malicious image | OIDC federation (no long-lived cloud keys in CI), branch protection, immutable image tags (ECR) / pinned tags (ACR) | Image signing (cosign) + admission verification |
| 3 | **Tampering** | Manual `kubectl edit` changes running workload | ArgoCD `selfHeal` reverts drift; Git is source of truth | Alert on ArgoCD OutOfSync events |
| 4 | Tampering | Malicious dependency in the image | Pinned-ish requirements, Trivy scan gate in Azure Pipelines (HIGH/CRITICAL fails), slim multi-stage image | SBOM generation; Dependabot/Renovate; base-image rebuild cadence |
| 5 | Tampering | Privileged pod / `:latest` image deployed | Kyverno admission policies + PSS baseline; policy API scores specs pre-merge (ADR-0003) | Enforce mode after audit period; image digest pinning |
| 6 | **Repudiation** | "Who deployed this?" is unanswerable | Every deploy is a Git commit; ArgoCD history; JSON logs with `request_id`; AKS/EKS audit logs to Log Analytics/CloudWatch | Centralised, tamper-evident log retention; deploy annotations on Grafana |
| 7 | **Information disclosure** | Secrets leak via Git or image layers | No secrets in repo/IaC; Key Vault + CSI mount; `.gitignore` covers `.env`, state, tfvars | Secret-scanning (gitleaks) in CI; pre-commit hooks |
| 8 | Information disclosure | Over-permissive pod identity reads all secrets | Workload identity per service account; node identity only pulls images (`AcrPull`); API SA has no K8s RBAC | Scope Key Vault RBAC per secret; periodic access reviews |
| 9 | Information disclosure | Verbose errors / sample data mistaken for real | API returns generic 500s; sample topology/metrics labelled as sample everywhere | Keep labelling discipline as real data sources are added |
| 10 | **Denial of service** | Traffic flood exhausts pods/nodes | HPA 3–10, APIM rate limiting, namespace ResourceQuota + LimitRange, NetworkPolicy default-deny egress | WAF (Azure Front Door / AWS WAF); load-test-derived limits |
| 11 | Denial of service | Noisy neighbour / runaway scale-out | Resource requests+limits on every container (policy-enforced), quota ceiling | PriorityClasses for platform vs app pods |
| 12 | **Elevation of privilege** | Container escape via root/privileged pod | Non-root uid 10001, read-only root FS, drop ALL caps, no privilege escalation, seccomp RuntimeDefault, PSS + Kyverno | Runtime security (Falco/Defender for Containers) |
| 13 | Elevation of privilege | SSRF from API to cloud metadata endpoint | API makes **no external calls**; egress NetworkPolicy allows DNS only; workload identity replaces IMDS credentials | Keep egress deny as features are added; explicit allow-list per dependency |
| 14 | Elevation of privilege | Compromised ArgoCD deploys anywhere | ArgoCD scoped to the `aegisops` namespace/project; repo credentials read-only | ArgoCD SSO + RBAC, AppProject restrictions, separate prod instance |

## Trust boundaries

1. **Internet → edge** (GitHub Pages, APIM, ingress): untrusted; TLS,
   rate limits, auth at APIM.
2. **Edge → cluster**: only the ingress namespace may reach API pods
   (NetworkPolicy).
3. **Pod → cloud**: workload identity token exchange; no stored keys.
4. **CI → registry/cluster**: OIDC short-lived tokens; CI cannot write
   to the cluster directly (ArgoCD pulls).
5. **Git → cluster**: ArgoCD is the only writer; branch protection is
   therefore a security control, not a formality.

## Explicit non-goals / accepted risks (lab scope)

- APIM Developer SKU has no SLA and limited HA — accepted for dev;
  StandardV2/Premium required before real traffic.
- No WAF, no image signing, no runtime threat detection yet — listed
  above as next steps, in priority order: secret scanning in CI →
  cosign signing + verify at admission → WAF → runtime security.
- CORS defaults to `*` for the public demo console; the Helm value must
  be tightened to the console origin for any non-demo deployment.
