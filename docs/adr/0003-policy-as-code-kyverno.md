# ADR-0003: Policy as code with Kyverno (mirrored in the API)

- **Status:** Accepted
- **Date:** 2026-12-26
- **Deciders:** Subhasis Nanda (platform)

## Context

The Helm chart already ships a hardened pod spec (non-root, read-only
root filesystem, dropped capabilities, probes, requests/limits). Charts
only govern what *we* deploy, though — anyone with namespace access can
apply a privileged pod with a `:latest` image. Guardrails must be
enforced at admission time, and engineers need feedback *before* merge,
not a rejected deploy after it.

Options: Kyverno, OPA Gatekeeper, Pod Security Standards alone, or
CI-only checks (e.g. kube-linter).

## Decision

- **Kyverno** enforces policy at admission: policies are plain YAML
  (readable by the whole team), it can validate/mutate/generate, and it
  reports violations as Kubernetes PolicyReports. Gatekeeper's Rego is
  more powerful but a steeper learning curve for the same rule set.
- **Pod Security Standards** (baseline enforce / restricted warn) are set
  on the namespace as a floor that works even if Kyverno is down.
- **The same rules are mirrored in the API**
  (`POST /api/v1/policy/evaluate`, rules POL-001…POL-011) and in the
  console, so a spec can be scored pre-merge in CI or interactively.
  Critical/high failures return `admission: deny`, matching Kyverno's
  enforce mode.
- Roll out in **audit mode first**, fix violations, then switch to
  enforce per policy — never big-bang enforce on a live cluster.

The rule set: pinned image tags, non-root, read-only root FS, no
privilege escalation, drop ALL capabilities, requests + limits, liveness
+ readiness probes, ≥2 replicas, standard labels, no privileged/
host-network.

## Consequences

**Positive:** unsafe workloads are blocked by the platform, not by code
review vigilance; one rule set, three feedback points (console, CI/API,
admission); PolicyReports give a compliance view for free.

**Negative / costs:** Kyverno is another control-plane component to run
and upgrade; admission webhooks are on the critical path (use
`failurePolicy: Ignore` for non-critical policies so a Kyverno outage
does not block all deploys); the API mirror must be kept in sync with
the Kyverno policies — divergence is a bug, and the rule IDs (POL-xxx)
exist to make that checkable.

**Revisit if:** policies need complex cross-resource logic (Gatekeeper/
OPA territory) or the org standardises on Azure Policy for AKS.
