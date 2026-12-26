# Security Policy

## Reporting
Report vulnerabilities privately via GitHub Security Advisories
(repo > Security > Report a vulnerability). Do not open public
issues for exploitable flaws. Expect acknowledgement within 72h.

## Hardening baseline
- Chaos/admin endpoints require `AEGIS_ADMIN_TOKEN` (Bearer,
  constant-time compare); unset = local-dev only, loud startup warning.
- Rate limiting, request IDs, structured JSON logs, body size caps.
- Containers: non-root, read-only root FS, drop ALL caps,
  no-new-privileges, seccomp RuntimeDefault, resource limits.
- NetworkPolicy default-deny; only gateway exposed.
- Images pinned by tag; SBOM (SPDX) generated + cosign-signed in CI.
- Audit log JSONL, mode 0600, size-rotated; ship to SIEM in prod.
- Secrets via Kubernetes Secret / External Secrets, never in git.
  The dev token in values/compose defaults MUST be rotated anywhere
  beyond a laptop/kind.
- Docker socket mount (Compose controller restart) is root-equivalent
  and local-demo only; Kubernetes uses probes + RBAC instead.
