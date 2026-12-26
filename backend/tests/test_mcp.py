"""Tests for the AegisAI MCP-style server. Run: cd backend && python -m pytest tests/ -q

Exercises the pure handle_request core — no subprocess or network needed.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import mcp_server  # noqa: E402


def rpc(method, params=None, req_id=1):
    req = {"jsonrpc": "2.0", "id": req_id, "method": method}
    if params is not None:
        req["params"] = params
    return mcp_server.handle_request(req)


def call_tool(name, arguments=None):
    return rpc("tools/call", {"name": name, "arguments": arguments or {}})


def test_initialize_and_ping():
    init = rpc("initialize", {})
    assert init["result"]["serverInfo"]["name"] == "aegisai-mcp"
    assert init["result"]["capabilities"]["tools"]
    assert rpc("ping")["result"] == {}


def test_tools_list_has_six_tools_with_schemas():
    tools = rpc("tools/list")["result"]["tools"]
    names = {tool["name"] for tool in tools}
    assert names == {"slo_error_budget", "topology_health",
                     "policy_evaluate", "incident_run",
                     "runbook_search", "anomaly_detect"}
    for tool in tools:
        assert tool["description"]
        assert tool["inputSchema"]["type"] == "object"


def test_tools_call_slo_error_budget_math():
    resp = call_tool("slo_error_budget", {"target_percent": 99.9,
                                          "window_days": 30,
                                          "downtime_minutes": 10})
    result = resp["result"]
    assert result["isError"] is False
    assert result["structuredContent"]["error_budget_minutes"] == 43.2
    assert result["structuredContent"]["budget_remaining_minutes"] == 33.2
    # Text content carries the same payload as JSON (MCP shape).
    assert json.loads(result["content"][0]["text"]) == \
        result["structuredContent"]


def test_tools_call_incident_run_blocks_unsafe():
    resp = call_tool("incident_run", {"scenario_id": "az-outage",
                                      "seed": 3, "autonomy": "autonomous"})
    payload = resp["result"]["structuredContent"]
    assert payload["scenario_id"] == "az-outage"
    assert payload["metrics"]["actions_blocked"] >= 1
    assert payload["citations"]


def test_tools_call_runbook_search_and_anomaly_detect():
    search = call_tool("runbook_search",
                       {"query": "certificate expiry tls", "k": 2})
    assert search["result"]["structuredContent"]["results"][0]["id"] == "RB-005"
    anomaly = call_tool("anomaly_detect",
                        {"series": [10, 11, 9, 10, 12, 10, 11, 9, 10, 11,
                                    90, 10, 11, 10]})
    assert 10 in anomaly["result"]["structuredContent"]["anomalies"]


def test_tools_call_policy_and_topology():
    policy = call_tool("policy_evaluate", {"spec": {
        "name": "api", "image": "registry/api:latest", "replicas": 1}})
    payload = policy["result"]["structuredContent"]
    assert payload["admission"] == "deny"
    assert "image-pinned" in payload["violations"]
    topo = call_tool("topology_health")
    assert topo["result"]["structuredContent"]["summary"]["total"] == 8


def test_unknown_tool_is_in_band_error():
    resp = call_tool("no-such-tool")
    assert resp["result"]["isError"] is True
    assert "unknown tool" in resp["result"]["content"][0]["text"]


def test_bad_tool_arguments_are_in_band_error():
    resp = call_tool("incident_run", {"scenario_id": "nope"})
    assert resp["result"]["isError"] is True


def test_unknown_method_is_jsonrpc_error():
    resp = rpc("resources/list")
    assert resp["error"]["code"] == -32601
    assert "result" not in resp


def test_malformed_request_and_notification():
    bad = mcp_server.handle_request({"method": "ping"})  # no jsonrpc field
    assert bad["error"]["code"] == -32600
    note = mcp_server.handle_request(
        {"jsonrpc": "2.0", "method": "notifications/initialized"})
    assert note is None
