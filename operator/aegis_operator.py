"""AegisAI Kubernetes operator template (kopf-style, AegisPolicy CRD).

Honesty note: this is a *code-complete template*, not an operator running
in a live cluster. The reconcile logic (``evaluate_policy`` /
``reconcile``) is pure Python and unit-testable without a cluster; the
kopf handlers at the bottom only register when kopf is installed. To run
it for real:

    pip install kopf kubernetes
    kubectl apply -f crd-aegispolicy.yaml -f rbac.yaml
    kopf run aegis_operator.py --namespace aegisai
    # or deploy it: kubectl apply -f deployment.yaml

What it does: watches ``AegisPolicy`` custom resources
(``aegispolicies.aegisai.io``) that declare a workload's desired posture
(image, replicas, resources, security context, probes, labels) and
continuously evaluates that spec against the platform policy rules —
the same rules as the FastAPI policy endpoint and the Kyverno gate —
writing ``Ready`` / ``Degraded`` status conditions and emitting events.
It deliberately does *not* mutate workloads: admission (Kyverno) blocks
bad specs, this operator reports drift/posture for specs that exist.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

try:  # kopf is optional: the module must import/compile without it.
    import kopf
except ImportError:  # pragma: no cover - exercised when kopf absent
    kopf = None  # type: ignore[assignment]

GROUP, VERSION, PLURAL = "aegisai.io", "v1alpha1", "aegispolicies"


def _condition(cond_type: str, status: bool, reason: str,
               message: str) -> dict[str, Any]:
    """Build a metav1-style status condition."""
    return {
        "type": cond_type,
        "status": "True" if status else "False",
        "reason": reason,
        "message": message,
        "lastTransitionTime": datetime.now(timezone.utc).isoformat(),
    }


def evaluate_policy(spec: dict[str, Any]) -> dict[str, Any]:
    """Evaluate an AegisPolicy spec; return violations, score, conditions.

    Pure function — no Kubernetes client — so CI can test the exact logic
    the operator runs in-cluster.
    """
    spec = spec or {}
    image = str(spec.get("image", ""))
    resources = spec.get("resources") or {}
    requests = resources.get("requests") or {}
    limits = resources.get("limits") or {}
    security = spec.get("securityContext") or {}
    probes = spec.get("probes") or {}
    labels = spec.get("labels") or {}
    min_replicas = 3 if spec.get("environment") == "production" else 2

    checks: list[tuple[str, bool, str, str]] = [
        ("image-pinned",
         bool(image) and not image.endswith(":latest")
         and ":" in image.rsplit("/", 1)[-1],
         "high", "image must carry an immutable tag (not :latest)"),
        ("replicas", int(spec.get("replicas", 0)) >= min_replicas,
         "medium", f"replicas must be >= {min_replicas} for availability"),
        ("run-as-non-root", bool(security.get("runAsNonRoot")),
         "high", "securityContext.runAsNonRoot must be true"),
        ("read-only-rootfs", bool(security.get("readOnlyRootFilesystem")),
         "medium", "securityContext.readOnlyRootFilesystem should be true"),
        ("drop-all-capabilities",
         "ALL" in ((security.get("capabilities") or {}).get("drop") or []),
         "high", "capabilities.drop must include ALL"),
        ("resource-requests", bool(requests.get("cpu") and requests.get("memory")),
         "medium", "resources.requests cpu+memory are required for scheduling"),
        ("resource-limits", bool(limits.get("cpu") and limits.get("memory")),
         "medium", "resources.limits cpu+memory are required for isolation"),
        ("probes", bool(probes.get("liveness") and probes.get("readiness")),
         "medium", "liveness and readiness probes are required"),
        ("owner-label", bool(labels.get("owner")),
         "low", "labels.owner is required for accountability"),
    ]
    violations = [{"rule": rule, "severity": severity, "message": message}
                  for rule, passed, severity, message in checks if not passed]
    score = round(100 * (len(checks) - len(violations)) / len(checks))
    blocking = [v for v in violations if v["severity"] in ("high", "critical")]
    ready = not blocking
    conditions = [
        _condition("Ready", ready,
                   "PolicyCompliant" if ready else "PolicyViolation",
                   "All blocking policy rules pass" if ready else
                   "Blocking violations: "
                   + ", ".join(v["rule"] for v in blocking)),
        _condition("Degraded", bool(violations) and ready,
                   "NonBlockingViolations" if violations and ready
                   else "NoDegradation",
                   f"{len(violations)} non-blocking violation(s); score {score}"
                   if violations and ready else "Posture healthy"),
    ]
    return {"score": score, "ready": ready, "violations": violations,
            "conditions": conditions}


def reconcile(spec: dict[str, Any], name: str = "unnamed",
              namespace: str = "default") -> dict[str, Any]:
    """Reconcile one AegisPolicy: status patch + events to emit.

    Returns ``{"status": {...}, "events": [...]}`` — the handler layer
    applies the status via the kopf patch object and emits the events.
    """
    evaluation = evaluate_policy(spec)
    events = []
    for violation in evaluation["violations"]:
        events.append({
            "type": "Warning" if violation["severity"] in ("high", "critical")
                    else "Normal",
            "reason": "PolicyViolation",
            "message": f"AegisPolicy {namespace}/{name}: "
                       f"{violation['rule']} — {violation['message']}",
        })
    if not evaluation["violations"]:
        events.append({
            "type": "Normal", "reason": "PolicyCompliant",
            "message": f"AegisPolicy {namespace}/{name} is fully compliant "
                       f"(score {evaluation['score']})",
        })
    status = {
        "score": evaluation["score"],
        "ready": evaluation["ready"],
        "violationCount": len(evaluation["violations"]),
        "conditions": evaluation["conditions"],
        "observedGeneration": spec.get("generation", 1) if spec else 1,
    }
    return {"status": status, "events": events}


# ---------------------------------------------------------------------------
# kopf handlers (registered only when kopf is installed)
# ---------------------------------------------------------------------------

def _handle(spec: dict[str, Any], name: str, namespace: str,
            patch: Any, logger: Any) -> dict[str, Any]:
    """Shared handler body: reconcile, patch status, log events."""
    outcome = reconcile(dict(spec), name=name, namespace=namespace)
    if patch is not None:
        patch.status.update(outcome["status"])
    for event in outcome["events"]:
        if logger is not None:
            logger.info("%s %s: %s", event["type"], event["reason"],
                        event["message"])
    return outcome["status"]


if kopf is not None:  # pragma: no cover - needs a live cluster + kopf

    @kopf.on.create(GROUP, VERSION, PLURAL)
    @kopf.on.update(GROUP, VERSION, PLURAL)
    @kopf.on.resume(GROUP, VERSION, PLURAL)
    def aegispolicy_reconcile(spec, name, namespace, patch, logger, **_):
        """Reconcile on create/update/resume of an AegisPolicy."""
        return _handle(spec, name, namespace, patch, logger)

    @kopf.on.delete(GROUP, VERSION, PLURAL)
    def aegispolicy_delete(name, namespace, logger, **_):
        """Deletion needs no cleanup: the operator owns no child resources."""
        logger.info("AegisPolicy %s/%s deleted; nothing to clean up",
                    namespace, name)


if __name__ == "__main__":  # smoke demo without a cluster
    demo_spec = {
        "image": "acraegisai.azurecr.io/api:1.4.2", "replicas": 3,
        "environment": "production",
        "resources": {"requests": {"cpu": "250m", "memory": "256Mi"},
                      "limits": {"cpu": "500m", "memory": "512Mi"}},
        "securityContext": {"runAsNonRoot": True,
                            "readOnlyRootFilesystem": True,
                            "capabilities": {"drop": ["ALL"]}},
        "probes": {"liveness": True, "readiness": True},
        "labels": {"owner": "platform"},
    }
    import json
    print(json.dumps(reconcile(demo_spec, name="api", namespace="aegisai"),
                     indent=2))
