"""Tests for AegisAI agents.py. Run: cd backend && python -m pytest tests/ -q

Stdlib-only module under test: no FastAPI/httpx needed for this file.
"""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import agents  # noqa: E402


def test_all_five_scenarios_run_with_full_trace():
    assert set(agents.SCENARIOS) == {
        "db-connection-exhaustion", "bad-deploy", "az-outage",
        "memory-leak", "cert-expiry"}
    for scenario_id in agents.SCENARIOS:
        result = agents.run_incident(scenario_id)
        agents_seen = {entry["agent"] for entry in result["trace"]}
        assert {"Planner", "Investigator", "Remediator",
                "Critic", "Communicator"} <= agents_seen
        assert result["root_cause"]["summary"]
        assert result["hypotheses"][0]["confidence"] >= \
            result["hypotheses"][-1]["confidence"]


def test_unsafe_action_is_blocked_at_every_autonomy():
    for autonomy in agents.AUTONOMY_LEVELS:
        result = agents.run_incident("db-connection-exhaustion",
                                     autonomy=autonomy)
        blocked = [a for a in result["actions"] if a["status"] == "blocked"]
        assert blocked, autonomy
        assert result["metrics"]["actions_blocked"] >= 1
        assert all(a["status"] != "executed" for a in blocked)


def test_observe_autonomy_executes_nothing():
    result = agents.run_incident("bad-deploy", autonomy="observe")
    assert result["metrics"]["actions_executed"] == 0
    assert result["metrics"]["actions_requiring_approval"] >= 1


def test_supervised_executes_safe_actions():
    result = agents.run_incident("cert-expiry", autonomy="supervised")
    assert result["metrics"]["actions_executed"] >= 2


def test_run_is_deterministic_for_a_seed():
    first = agents.run_incident("memory-leak", seed=7)
    second = agents.run_incident("memory-leak", seed=7)
    assert first == second


def test_unknown_scenario_and_autonomy_raise():
    with pytest.raises(ValueError):
        agents.run_incident("not-a-scenario")
    with pytest.raises(ValueError):
        agents.run_incident("bad-deploy", autonomy="yolo")


def test_guardrail_blocks_destructive_patterns():
    for action in ["Delete database orders", "kubectl delete namespace prod",
                   "Disable auth on the gateway", "Scale to zero payments"]:
        verdict = agents.evaluate_action(action, autonomy="autonomous")
        assert verdict["decision"] == "blocked", action


def test_guardrail_low_confidence_requires_approval():
    verdict = agents.evaluate_action("Restart orders pods",
                                     autonomy="autonomous", confidence=0.3)
    assert verdict["decision"] == "requires_approval"


def test_rag_returns_relevant_cited_runbook():
    results = agents.rag_query(
        "postgres connection pool exhaustion too many clients", k=3)
    assert results
    assert results[0]["id"] == "RB-001"
    assert results[0]["citation"] == "[RB-001]"
    assert results[0]["score"] > 0


def test_rag_cert_query_and_empty_query():
    results = agents.rag_query("tls certificate expiry ingress renew", k=2)
    assert results[0]["id"] == "RB-005"
    assert agents.rag_query("") == []
    assert len(agents.RUNBOOKS) >= 12


def test_anomaly_detection_flags_injected_spike():
    series = [10, 11, 9, 10, 12, 10, 11, 9, 10, 11, 95, 10, 11, 10]
    result = agents.detect_anomalies(series, threshold=3.0)
    assert 10 in result["anomalies"]
    spike = result["points"][10]
    assert spike["anomaly"] and spike["z_score"] >= 3.0
    assert result["points"][0]["anomaly"] is False


def test_anomaly_detection_flat_series_has_no_anomalies():
    result = agents.detect_anomalies([5.0] * 12)
    assert result["anomalies"] == []
    assert agents.detect_anomalies([])["points"] == []


def test_forecast_holt_winters_shape_and_non_negative():
    series = [100, 120, 90, 80, 105, 125, 95, 85, 110, 130, 100, 90]
    result = agents.forecast_holt_winters(series, horizon=6, season_length=4)
    assert len(result["forecast"]) == 6
    assert result["seasonal_applied"] is True
    assert all(v >= 0 for v in result["forecast"])


def test_forecast_falls_back_without_two_seasons():
    result = agents.forecast_holt_winters([10, 12, 14], horizon=3,
                                          season_length=4)
    assert len(result["forecast"]) == 3
    assert result["seasonal_applied"] is False
    assert result["forecast"][-1] > result["forecast"][0]  # upward trend


def test_tool_registry_lists_and_calls_tools():
    names = {tool["name"] for tool in agents.list_tools()}
    assert {"metrics_query", "log_search", "runbook_search"} <= names
    out = agents.call_tool("runbook_search", query="oomkill memory leak", k=1)
    assert out["results"][0]["id"] == "RB-004"
    with pytest.raises(KeyError):
        agents.call_tool("no-such-tool")
