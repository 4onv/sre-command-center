# ADR-0002: Multi-cloud, Azure primary

- **Status:** Accepted
- **Date:** 2026-12-26
- **Deciders:** Subhasis Nanda (platform)

## Context

The platform should prove portability (the same workload on more than one
cloud) without paying the full cost of active-active multi-cloud:
duplicated data, cross-cloud networking, and two of everything to secure
and observe. The author's production background is Azure (integration,
DevOps, AZ-400); AWS experience is hands-on labs/projects.

## Decision

- **Azure is primary.** AKS + ACR + Key Vault + Log Analytics + APIM,
  described twice on purpose: Terraform
  ([`infra/terraform/azure/`](../../infra/terraform/azure/)) for the
  cross-cloud toolchain, Bicep ([`infra/bicep/`](../../infra/bicep/)) for
  Azure-native teams.
- **AWS is a proven secondary.** EKS + ECR + VPC + CloudWatch in Terraform
  ([`infra/terraform/aws/`](../../infra/terraform/aws/)), self-contained
  (no external modules) so it stays readable.
- **Portability lives in the workload, not the platform.** The app is a
  container + Helm chart with no cloud SDK calls; cloud identity is
  injected (workload identity / IRSA), secrets are mounted, and ingress/
  registry differences are values, not code.
- The API is stateless, so there is no data-replication problem to solve.
  If state is ever added, it lands in the primary cloud first and this
  ADR gets revisited before any active-active claim is made.

## Consequences

**Positive:** one deep platform (Azure) plus a credible, tested exit/
expansion path (AWS); skills and IaC transfer; no lowest-common-denominator
abstractions in app code.

**Negative / costs:** two IaC stacks to keep in sync when the platform
changes; feature asymmetry (APIM vs ALB, Key Vault CSI vs Secrets Manager)
means the secondary cloud is "equivalent", not identical; running both
clusters costs real money — the AWS stack is for validation, not 24×7,
unless a workload justifies it.

**Honesty note:** this is a portfolio/lab platform. "Multi-cloud" here
means *deployable* to either cloud from the same chart — not a claim of
production active-active operation.
