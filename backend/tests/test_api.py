"""Tests for the AegisOps API. Run: cd backend && python -m pytest tests/ -q

Requires test-only deps: pytest, httpx (FastAPI TestClient transport).
They are intentionally not in requirements.txt (runtime image stays slim);
CI installs them separately — see .github/workflows/ci.yml.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.testclient import TestClient  # noqa: E402

from main import app  # noqa: E402

client = TestClient(app)


def test_healthz_and_readyz():
    r = client.get("/healthz")
    assert r.status_code == 200 and r.json()["status"] == "ok"
    r = client.get("/readyz")
    assert r.status_code == 200 and r.json()["status"] == "ready"


def test_topology_has_eight_services_with_edges():
    body = client.get("/api/v1/topology").json()
    assert body["summary"]["total"] == 8
    names = {s["name"] for s in body["services"]}
    assert {"edge-gateway", "orders", "payments", "postgres-primary"} <= names
    for edge in body["edges"]:
        assert edge["from"] in names and edge["to"] in names


def test_metrics_summary():
    body = client.get("/api/v1/metrics-summary").json()
    assert body["services"] == 8
    assert body["total_replicas"] > 0
    assert "orders" in body["degraded_or_down"]


def test_slo_budget_math_99_9_over_30_days():
    # 99.9% over 30 days = 43.2 minutes of error budget.
    body = client.post("/api/v1/slo", json={
        "target_percent": 99.9, "window_days": 30, "downtime_minutes": 10,
    }).json()
    assert body["error_budget_minutes"] == 43.2
    assert body["budget_remaining_minutes"] == 33.2
    assert body["status"] == "healthy"
    assert len(body["burn_rate_alerts"]) == 4


def test_slo_breached():
    body = client.post("/api/v1/slo", json={
        "target_percent": 99.95, "window_days": 30, "downtime_minutes": 60,
    }).json()
    assert body["status"] == "breached"
    assert body["budget_remaining_minutes"] < 0


def test_slo_rejects_nonsense_target():
    r = client.post("/api/v1/slo", json={"target_percent": 100})
    assert r.status_code == 422


GOOD_SPEC = {
    "name": "aegisops-api",
    "image": "acraegisops.azurecr.io/aegisops-api:1.4.2",
    "replicas": 3,
    "run_as_non_root": True,
    "run_as_user": 10001,
    "read_only_root_filesystem": True,
    "allow_privilege_escalation": False,
    "capabilities_drop": ["ALL"],
    "cpu_request": "250m", "memory_request": "256Mi",
    "cpu_limit": "500m", "memory_limit": "512Mi",
    "liveness_probe": True, "readiness_probe": True,
    "labels": {"app": "aegisops-api", "owner": "platform"},
}


def test_policy_good_spec_scores_100_and_allows():
    body = client.post("/api/v1/policy/evaluate", json=GOOD_SPEC).json()
    assert body["score_percent"] == 100
    assert body["admission"] == "allow"
    assert body["blocking_failures"] == []


def test_policy_bad_spec_is_denied():
    body = client.post("/api/v1/policy/evaluate", json={
        "name": "bad", "image": "nginx:latest", "replicas": 1, "privileged": True,
    }).json()
    assert body["admission"] == "deny"
    assert body["score_percent"] < 50
    assert "POL-001" in body["blocking_failures"]  # :latest tag
    assert "POL-011" in body["blocking_failures"]  # privileged


def test_chaos_estimate_pod_kill():
    body = client.post("/api/v1/chaos/estimate", json={
        "fault": "pod-kill", "target_service": "orders", "duration_minutes": 15,
    }).json()
    assert body["target_known"] is True
    assert body["self_heals"] is True
    assert "api-gateway" in body["direct_dependents"]
    assert 0 < body["budget_consumed_percent"] < 100
    assert body["abort_criteria"]


def test_chaos_estimate_unknown_target_still_answers():
    body = client.post("/api/v1/chaos/estimate", json={
        "fault": "az-failure", "target_service": "does-not-exist",
    }).json()
    assert body["target_known"] is False
    assert body["risk"] == "high"  # AZ failure does not self-heal
