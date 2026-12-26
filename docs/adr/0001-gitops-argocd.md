# ADR-0001: GitOps delivery with ArgoCD

- **Status:** Accepted
- **Date:** 2026-12-26
- **Deciders:** Subhasis Nanda (platform)

## Context

AegisOps deploys a Helm chart to AKS (primary) and EKS (secondary). The
delivery mechanism must guarantee that what runs in the cluster is what
was reviewed in Git, make rollbacks trivial, and work identically on both
clouds. Options considered: CI pushes with `kubectl`/`helm` from the
pipeline; GitOps pull with ArgoCD; GitOps pull with Flux.

## Decision

Use **ArgoCD** as the deployment engine, with the Application defined in
[`deploy/argocd/application.yaml`](../../deploy/argocd/application.yaml):

- Automated sync with `prune: true` and `selfHeal: true` — Git is the
  single source of truth; manual cluster edits are reverted.
- CI's job ends at building/scanning the image and bumping `image.tag`
  in `values.yaml`; CI holds no cluster credentials.
- Retry with backoff, server-side apply, and `ignoreDifferences` on
  Deployment replicas so ArgoCD never fights the HPA.
- Azure Pipelines retains an approval-gated Helm deploy stage for
  environments whose change process requires a human gate; it is an
  alternative path, not a second writer — a given cluster uses one or
  the other.

ArgoCD over Flux for its UI (sync status, diff, history are immediately
legible to engineers new to GitOps) and first-class Helm support.

## Consequences

**Positive:** auditable deployments (every change is a commit), instant
rollback (revert), drift detection for free, identical flow on AKS/EKS,
no long-lived cluster credentials in CI.

**Negative / costs:** ArgoCD itself must be installed, secured (SSO,
RBAC, repo credentials), and upgraded; a bad merge to `main` deploys
automatically, so branch protection + required CI checks are mandatory,
not optional. Secrets must not live in Git — they come from Key Vault via
CSI/workload identity.

**Revisit if:** multi-cluster ApplicationSets are needed at scale, or the
org standardises on Flux/Azure GitOps (AKS's built-in Flux extension).
