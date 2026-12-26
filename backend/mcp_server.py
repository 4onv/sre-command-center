"""AegisAI MCP-style server: JSON-RPC 2.0 over stdio (stdlib only).

Honesty note: this is an *MCP-style* implementation following the Model
Context Protocol shape (``initialize``, ``tools/list``, ``tools/call``,
``ping``; tool ``inputSchema``; ``content``/``structuredContent`` results)
written from scratch with the Python standard library. It is not built on
an official MCP SDK, and its tools operate on simulated/local data (see
``agents.py``) — no live telemetry, no real infrastructure changes.

Run it
------
    cd backend && python3 mcp_server.py
    # then type one JSON-RPC request per line on stdin; one JSON response
    # per line is written to stdout (notifications get no response).

Example requests
----------------
    {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}
    {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
    {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
     "params": {"name": "slo_error_budget",
                "arguments": {"target_percent": 99.9, "window_days": 30,
                              "downtime_minutes": 10}}}
    {"jsonrpc": "2.0", "id": 4, "method": "tools/call",
     "params": {"name": "incident_run",
                "arguments": {"scenario_id": "bad-deploy", "seed": 7,
                              "autonomy": "supervised"}}}
    {"jsonrpc": "2.0", "id": 5, "method": "ping"}

Tools: slo_error_budget, topology_health, policy_evaluate, incident_run,
runbook_search, anomaly_detect.

``handle_request(req: dict) -> dict | None`` is the pure, testable core;
``main()`` is a thin stdin/stdout loop around it.
"""

from __future__ import annotations

import json
import sys
from typing import Any, Callable

import agents

SERVER_INFO = {"name": "aegisai-mcp", "version": "1.0.0"}
PROTOCOL_VERSION = "2024-11-05"

# JSON-RPC error codes (plus MCP-style tool errors returned in-band).
PARSE_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND = -32700, -32600, -32601
INVALID_PARAMS, INTERNAL_ERROR = -32602, -32603


# ---------------------------------------------------------------------------
# Tool implementations (local/simulated logic; agents.py where relevant)
# ---------------------------------------------------------------------------

def _slo_error_budget(target_percent: float = 99.9, window_days: int = 30,
                      downtime_minutes: float = 0.0) -> dict[str, Any]:
    """Error-budget math: 99.9% over 30 days = 43.2 budget minutes."""
    if not 0 < target_percent < 100:
        raise ValueError("target_percent must be between 0 and 100 (exclusive)")
    if window_days <= 0:
        raise ValueError("window_days must be positive")
    budget = (100.0 - target_percent) / 100.0 * window_days * 24 * 60
    remaining = budget - downtime_minutes
    return {
        "target_percent": target_percent, "window_days": window_days,
        "error_budget_minutes": round(budget, 2),
        "downtime_minutes": downtime_minutes,
        "budget_remaining_minutes": round(remaining, 2),
        "budget_remaining_percent": round(remaining / budget * 100, 2) if budget else 0.0,
        "status": "breached" if remaining < 0 else
                  "at-risk" if remaining < budget * 0.25 else "healthy",
    }


_TOPOLOGY = [
    {"name": "edge-gateway", "health": "healthy", "replicas": 3, "error_rate_percent": 0.02},
    {"name": "api-gateway", "health": "healthy", "replicas": 3, "error_rate_percent": 0.05},
    {"name": "identity", "health": "healthy", "replicas": 2, "error_rate_percent": 0.01},
    {"name": "orders", "health": "degraded", "replicas": 4, "error_rate_percent": 0.42},
    {"name": "payments", "health": "healthy", "replicas": 3, "error_rate_percent": 0.03},
    {"name": "notifications", "health": "healthy", "replicas": 2, "error_rate_percent": 0.18},
    {"name": "postgres-primary", "health": "healthy", "replicas": 2, "error_rate_percent": 0.0},
    {"name": "event-bus", "health": "healthy", "replicas": 3, "error_rate_percent": 0.04},
]


def _topology_health(service: str | None = None) -> dict[str, Any]:
    """Sample topology health (illustrative, not live telemetry)."""
    services = [s for s in _TOPOLOGY if service is None or s["name"] == service]
    if service is not None and not services:
        raise ValueError(f"unknown service '{service}'")
    by_health: dict[str, int] = {}
    for svc in services:
        by_health[svc["health"]] = by_health.get(svc["health"], 0) + 1
    return {"source": "sample-data (illustrative, not live telemetry)",
            "services": services,
            "summary": {"total": len(services), "by_health": by_health}}


def _policy_evaluate(spec: dict[str, Any] | None = None, **flat: Any) -> dict[str, Any]:
    """Score a deployment spec against a compact policy rule set.

    Accepts either ``{"spec": {...}}`` or flat spec fields. Mirrors the
    spirit of the FastAPI policy endpoint / Kyverno rules: pinned image,
    >=2 replicas, non-root, read-only rootfs, dropped capabilities,
    resource requests/limits, probes, owner label.
    """
    data: dict[str, Any] = {**(spec or {}), **flat}
    image = str(data.get("image", ""))
    checks = [
        ("image-pinned", bool(image) and not image.endswith(":latest")
         and ":" in image.rsplit("/", 1)[-1], "high"),
        ("replicas>=2", int(data.get("replicas", 0)) >= 2, "medium"),
        ("run-as-non-root", bool(data.get("run_as_non_root")), "high"),
        ("read-only-rootfs", bool(data.get("read_only_root_filesystem")), "medium"),
        ("drop-all-capabilities", "ALL" in (data.get("capabilities_drop") or []), "high"),
        ("no-privilege-escalation", data.get("allow_privilege_escalation") is False, "high"),
        ("resource-requests", bool(data.get("cpu_request") and data.get("memory_request")), "medium"),
        ("resource-limits", bool(data.get("cpu_limit") and data.get("memory_limit")), "medium"),
        ("probes", bool(data.get("liveness_probe") and data.get("readiness_probe")), "medium"),
        ("owner-label", bool((data.get("labels") or {}).get("owner")), "low"),
    ]
    results = [{"rule": rule, "passed": passed, "severity": severity}
               for rule, passed, severity in checks]
    failed = [r for r in results if not r["passed"]]
    score = round(100 * (len(results) - len(failed)) / len(results))
    deny = any(r["severity"] in ("high", "critical") for r in failed)
    return {"name": data.get("name", "unnamed"), "score": score,
            "admission": "deny" if deny else "allow",
            "results": results, "violations": [r["rule"] for r in failed]}


def _incident_run(scenario_id: str = "bad-deploy", seed: int = 42,
                  autonomy: str = "supervised") -> dict[str, Any]:
    """Run a simulated multi-agent incident via agents.run_incident."""
    return agents.run_incident(scenario_id, seed=int(seed), autonomy=autonomy)


def _runbook_search(query: str = "", k: int = 3) -> dict[str, Any]:
    """TF-IDF runbook retrieval with citations via agents.rag_query."""
    if not query:
        raise ValueError("query is required")
    return {"query": query, "results": agents.rag_query(query, k=int(k))}


def _anomaly_detect(series: list[float] | None = None,
                    threshold: float = 3.0) -> dict[str, Any]:
    """Z-score/EWMA anomaly detection via agents.detect_anomalies."""
    if not series:
        raise ValueError("series (non-empty list of numbers) is required")
    return agents.detect_anomalies([float(v) for v in series],
                                   threshold=float(threshold))


# ---------------------------------------------------------------------------
# Tool registry with MCP-style input schemas
# ---------------------------------------------------------------------------

def _schema(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    return {"type": "object", "properties": properties,
            "required": required or [], "additionalProperties": True}


TOOLS: dict[str, dict[str, Any]] = {
    "slo_error_budget": {
        "description": "Compute SLO error budget and remaining budget",
        "inputSchema": _schema({
            "target_percent": {"type": "number", "description": "e.g. 99.9"},
            "window_days": {"type": "integer", "default": 30},
            "downtime_minutes": {"type": "number", "default": 0}}),
        "fn": _slo_error_budget},
    "topology_health": {
        "description": "Sample service topology health summary",
        "inputSchema": _schema({
            "service": {"type": "string", "description": "optional filter"}}),
        "fn": _topology_health},
    "policy_evaluate": {
        "description": "Score a deployment spec against policy rules",
        "inputSchema": _schema({
            "spec": {"type": "object", "description": "deployment spec"}}),
        "fn": _policy_evaluate},
    "incident_run": {
        "description": "Run a simulated multi-agent incident scenario "
                       "(db-connection-exhaustion, bad-deploy, az-outage, "
                       "memory-leak, cert-expiry)",
        "inputSchema": _schema({
            "scenario_id": {"type": "string", "default": "bad-deploy"},
            "seed": {"type": "integer", "default": 42},
            "autonomy": {"type": "string",
                         "enum": list(agents.AUTONOMY_LEVELS),
                         "default": "supervised"}}),
        "fn": _incident_run},
    "runbook_search": {
        "description": "TF-IDF search over SRE runbooks with citations",
        "inputSchema": _schema({
            "query": {"type": "string"}, "k": {"type": "integer", "default": 3}},
            required=["query"]),
        "fn": _runbook_search},
    "anomaly_detect": {
        "description": "Z-score + EWMA anomaly detection over a numeric series",
        "inputSchema": _schema({
            "series": {"type": "array", "items": {"type": "number"}},
            "threshold": {"type": "number", "default": 3.0}},
            required=["series"]),
        "fn": _anomaly_detect},
}


def list_tools() -> list[dict[str, Any]]:
    """MCP tools/list payload rows (name, description, inputSchema)."""
    return [{"name": name, "description": t["description"],
             "inputSchema": t["inputSchema"]}
            for name, t in sorted(TOOLS.items())]


# ---------------------------------------------------------------------------
# JSON-RPC handling
# ---------------------------------------------------------------------------

def _result(req_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _error(req_id: Any, code: int, message: str,
           data: Any = None) -> dict[str, Any]:
    error: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return {"jsonrpc": "2.0", "id": req_id, "error": error}


def handle_request(req: dict[str, Any]) -> dict[str, Any] | None:
    """Handle one JSON-RPC request dict; return a response dict or None.

    ``None`` is returned for notifications (requests without an ``id``),
    per JSON-RPC. Tool-level failures (unknown tool, bad arguments) are
    returned as MCP-style ``isError`` results, while protocol problems
    (unknown method, malformed params) are JSON-RPC error objects.
    """
    if not isinstance(req, dict) or req.get("jsonrpc") != "2.0" \
            or not isinstance(req.get("method"), str):
        return _error(req.get("id") if isinstance(req, dict) else None,
                      INVALID_REQUEST, "Invalid Request: expected JSON-RPC 2.0 object")
    req_id, method = req.get("id"), req["method"]
    params = req.get("params") or {}
    if req_id is None:  # notification, e.g. notifications/initialized
        return None
    if not isinstance(params, dict):
        return _error(req_id, INVALID_PARAMS, "params must be an object")

    if method == "initialize":
        return _result(req_id, {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": SERVER_INFO,
            "instructions": "AegisAI MCP-style server over simulated/local "
                            "SRE data. Try tools/list, then tools/call."})
    if method == "ping":
        return _result(req_id, {})
    if method == "tools/list":
        return _result(req_id, {"tools": list_tools()})
    if method == "tools/call":
        name, arguments = params.get("name"), params.get("arguments") or {}
        if not isinstance(name, str) or not isinstance(arguments, dict):
            return _error(req_id, INVALID_PARAMS,
                          "tools/call requires params.name and params.arguments object")
        tool = TOOLS.get(name)
        if tool is None:
            return _result(req_id, {
                "content": [{"type": "text",
                             "text": f"unknown tool: {name}; "
                                     f"available: {sorted(TOOLS)}"}],
                "isError": True})
        fn: Callable[..., dict[str, Any]] = tool["fn"]
        try:
            output = fn(**arguments)
        except (ValueError, TypeError, KeyError) as exc:
            return _result(req_id, {
                "content": [{"type": "text", "text": f"tool error: {exc}"}],
                "isError": True})
        return _result(req_id, {
            "content": [{"type": "text", "text": json.dumps(output)}],
            "structuredContent": output, "isError": False})
    return _error(req_id, METHOD_NOT_FOUND, f"Method not found: {method}")


def main() -> None:
    """Read newline-delimited JSON-RPC requests from stdin until EOF."""
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError as exc:
            response: dict[str, Any] | None = _error(None, PARSE_ERROR,
                                                     f"Parse error: {exc}")
        else:
            try:
                response = handle_request(request)
            except Exception as exc:  # never crash the stdio loop
                response = _error(request.get("id") if isinstance(request, dict) else None,
                                  INTERNAL_ERROR, f"Internal error: {exc}")
        if response is not None:
            sys.stdout.write(json.dumps(response) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
