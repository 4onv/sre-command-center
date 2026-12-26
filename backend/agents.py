"""AegisAI multi-agent SRE orchestration (simulated, local, stdlib only).

AegisAI — Autonomous Multi-Agent SRE Platform, by Subhasis Nanda
(Multi-Cloud DevOps/SRE, Azure + AWS, AZ-400, GitHub @Subhasis0007).
Live demo: https://subhasis0007.github.io/sre-command-center/

Honesty note
------------
This is a *simulated / local* AI layer. There is no LLM call, no live
telemetry and no real infrastructure mutation here. Five deterministic
incident scenarios drive a Planner -> Investigator -> Remediator -> Critic
-> Communicator loop over a small tool registry; runbook retrieval is
TF-IDF (not embeddings); anomaly detection is z-score + EWMA; forecasting
is an additive Holt-Winters-lite. The point is to demonstrate the
*architecture* — orchestration, tool use, guardrails, citations and
evaluation hooks — with code that runs anywhere Python 3.10+ runs and is
fully unit-testable. A bring-your-own-key LLM can be slotted behind the
same agent interfaces later (see ``docs/ai-architecture.md``).

Public API
----------
- ``run_incident(scenario_id, seed=42, autonomy="supervised") -> dict``
- ``rag_query(query, k=3) -> list[dict]``  (TF-IDF over ``RUNBOOKS``)
- ``detect_anomalies(series, threshold=3.0, alpha=0.3) -> dict``
- ``forecast_holt_winters(series, horizon=6, season_length=4) -> dict``
- ``list_tools()`` / ``call_tool(name, **kwargs)`` / ``evaluate_action(...)``
- ``SCENARIOS``, ``RUNBOOKS`` data tables.
"""

from __future__ import annotations

import math
import random
import re
from collections import Counter
from typing import Any, Callable

__all__ = [
    "RUNBOOKS", "SCENARIOS", "AUTONOMY_LEVELS",
    "Planner", "Investigator", "Remediator", "Critic", "Communicator",
    "run_incident", "rag_query", "detect_anomalies", "forecast_holt_winters",
    "list_tools", "call_tool", "evaluate_action",
]

HONESTY_NOTE = (
    "Simulated/local AI: deterministic scenario data, TF-IDF retrieval and "
    "classical statistics. No LLM call, no live telemetry, no real "
    "infrastructure was changed."
)

# ---------------------------------------------------------------------------
# Runbook corpus for TF-IDF RAG (>= 12 documents)
# ---------------------------------------------------------------------------

RUNBOOKS: list[dict[str, Any]] = [
    {"id": "RB-001", "title": "Database connection pool exhaustion",
     "tags": ["database", "postgres", "connections", "pool"],
     "text": "Symptoms: rising p95 latency, 'too many clients' or pool wait "
             "timeouts, active connections pinned at the pool maximum. "
             "Check pg_stat_activity for idle-in-transaction sessions and "
             "long-running queries. Mitigate by raising the pool ceiling "
             "temporarily, enabling PgBouncer transaction pooling, killing "
             "stuck sessions, and fixing connection leaks in the service. "
             "Never restart the primary database as a first response."},
    {"id": "RB-002", "title": "Bad deploy rollback procedure",
     "tags": ["deploy", "rollback", "release", "canary"],
     "text": "When error rate or latency regresses within minutes of a "
             "release, halt the rollout, compare the new version against "
             "the previous revision, and roll back with the GitOps "
             "controller (argocd app rollback or kubectl rollout undo). "
             "Verify burn rate returns to baseline before re-deploying "
             "with a canary and automated analysis."},
    {"id": "RB-003", "title": "Availability zone outage response",
     "tags": ["az", "zone", "failover", "kubernetes"],
     "text": "If a whole availability zone is impaired, confirm with cloud "
             "health events, cordon affected nodes, let topology spread "
             "constraints reschedule pods into healthy zones, and shift "
             "traffic with DNS or load-balancer weights. Watch capacity "
             "headroom: surviving zones must absorb the load before "
             "declaring mitigation complete."},
    {"id": "RB-004", "title": "Memory leak and OOMKill triage",
     "tags": ["memory", "oomkill", "leak", "kubernetes"],
     "text": "Sawtooth memory growth ending in OOMKill (exit code 137) "
             "indicates a leak or undersized limits. Capture heap "
             "profiles, compare working set against requests and limits, "
             "raise limits as a stopgap, restart pods on a rolling basis, "
             "and file a leak fix with the owning team."},
    {"id": "RB-005", "title": "TLS certificate expiry",
     "tags": ["tls", "certificate", "expiry", "ingress"],
     "text": "Certificate expiry causes sudden TLS handshake failures at "
             "the ingress or API gateway. Check notAfter dates with "
             "openssl s_client, renew through cert-manager or Key Vault, "
             "reload the ingress, and add expiry alerting at 30, 14 and "
             "7 days. Rotate any key material that may have been exposed."},
    {"id": "RB-006", "title": "SLO burn-rate alert response",
     "tags": ["slo", "error-budget", "burn-rate", "alerting"],
     "text": "Multi-window burn-rate alerts (14.4x over 1h/5m, 6x over "
             "6h/30m) mean the error budget is being consumed too fast. "
             "Page the owning team, freeze risky deploys, identify the "
             "top error contributors, and track budget remaining before "
             "resuming normal release cadence."},
    {"id": "RB-007", "title": "Kubernetes CrashLoopBackOff",
     "tags": ["kubernetes", "crashloop", "pods"],
     "text": "CrashLoopBackOff: read previous container logs, check "
             "readiness and liveness probe configuration, verify config "
             "maps and secrets exist, and confirm image pull succeeds. "
             "Fix the root cause rather than deleting pods repeatedly."},
    {"id": "RB-008", "title": "High CPU saturation and throttling",
     "tags": ["cpu", "throttling", "hpa", "autoscaling"],
     "text": "CPU throttling with rising latency: compare usage against "
             "requests, check HPA scaling behaviour and stabilization "
             "windows, profile hot paths, and rightsize requests before "
             "adding nodes. Noisy neighbours on shared nodes are a "
             "common hidden cause."},
    {"id": "RB-009", "title": "Queue backlog and consumer lag",
     "tags": ["queue", "kafka", "event-bus", "lag"],
     "text": "Consumer lag growing on the event bus: check partition "
             "assignment, poison messages, downstream database latency "
             "and consumer replica count. Scale consumers, replay from "
             "a safe offset, and add lag-based autoscaling."},
    {"id": "RB-010", "title": "DNS resolution failures",
     "tags": ["dns", "networking", "coredns"],
     "text": "Intermittent DNS failures usually trace to CoreDNS "
             "saturation, ndots search-domain expansion, or upstream "
             "resolver issues. Check CoreDNS pods, query latency, and "
             "consider node-local DNS cache."},
    {"id": "RB-011", "title": "Disk pressure and PVC exhaustion",
     "tags": ["disk", "pvc", "storage", "kubernetes"],
     "text": "Node disk pressure evicts pods. Identify large logs and "
             "images, expand persistent volume claims where supported, "
             "enable log rotation, and alert at 80 percent utilisation. "
             "Never delete persistent volume claims to free space."},
    {"id": "RB-012", "title": "Secrets rotation and Key Vault access",
     "tags": ["secrets", "key-vault", "identity", "rotation"],
     "text": "Rotate secrets through Key Vault or KMS with workload "
             "identity, dual-publish old and new versions during "
             "transition, restart consumers in waves, and revoke the old "
             "version only after verification. Never print secret values "
             "into logs or tickets."},
    {"id": "RB-013", "title": "API gateway rate limiting and 429s",
     "tags": ["api-gateway", "rate-limit", "apim", "429"],
     "text": "A spike of 429 responses means rate-limit policies are "
             "shedding load. Identify the offending client or retry "
             "storm, apply per-client quotas, add jittered backoff in "
             "clients, and raise limits only with capacity evidence."},
    {"id": "RB-014", "title": "Postmortem and incident communication",
     "tags": ["postmortem", "communication", "incident"],
     "text": "Publish status updates every 30 minutes during a major "
             "incident, name an incident commander, keep a timeline, and "
             "write a blameless postmortem with action items, owners and "
             "due dates within five business days."},
]

_STOPWORDS = {
    "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with",
    "is", "are", "be", "by", "at", "as", "it", "this", "that", "when",
    "check", "never",
}


def _tokenize(text: str) -> list[str]:
    """Lowercase alphanumeric tokens minus a small stopword list."""
    return [t for t in re.findall(r"[a-z0-9]+", text.lower())
            if t not in _STOPWORDS and len(t) > 1]


def _tfidf_index() -> tuple[list[Counter], dict[str, float]]:
    """Build per-document term counts and smoothed IDF weights."""
    docs = [Counter(_tokenize(f"{d['title']} {' '.join(d['tags'])} {d['text']}"))
            for d in RUNBOOKS]
    n = len(docs)
    df: Counter = Counter()
    for doc in docs:
        df.update(doc.keys())
    idf = {term: math.log((1 + n) / (1 + count)) + 1.0
           for term, count in df.items()}
    return docs, idf


_DOC_TF, _IDF = _tfidf_index()


def rag_query(query: str, k: int = 3) -> list[dict[str, Any]]:
    """TF-IDF cosine retrieval over the runbook corpus, with citations.

    Returns up to ``k`` results sorted by descending score, each carrying
    a stable citation id (``[RB-001]``) so agent output can cite its
    source. This is lexical retrieval, not embedding search: it matches
    shared vocabulary, not paraphrases (see docs/ai-architecture.md).
    """
    q_counts = Counter(_tokenize(query))
    if not q_counts or k <= 0:
        return []
    q_vec = {t: c * _IDF.get(t, 0.0) for t, c in q_counts.items()}
    q_norm = math.sqrt(sum(v * v for v in q_vec.values())) or 1.0
    scored: list[dict[str, Any]] = []
    for doc, tf in zip(RUNBOOKS, _DOC_TF):
        dot = sum(q_vec[t] * tf.get(t, 0) * _IDF.get(t, 0.0) for t in q_vec)
        d_norm = math.sqrt(sum((c * _IDF.get(t, 0.0)) ** 2
                               for t, c in tf.items())) or 1.0
        score = dot / (q_norm * d_norm)
        if score > 0:
            scored.append({
                "id": doc["id"], "title": doc["title"],
                "citation": f"[{doc['id']}]",
                "score": round(score, 4), "tags": doc["tags"],
                "snippet": doc["text"][:220],
            })
    scored.sort(key=lambda r: r["score"], reverse=True)
    return scored[:k]


# ---------------------------------------------------------------------------
# Classical ML helpers: anomaly detection + forecasting
# ---------------------------------------------------------------------------

def detect_anomalies(series: list[float], threshold: float = 3.0,
                     alpha: float = 0.3) -> dict[str, Any]:
    """Flag points whose |z-score| exceeds ``threshold``; track EWMA too.

    Z-scores use the series mean/population stdev, which suits the short
    simulated windows here; EWMA (smoothing factor ``alpha``) is reported
    per point so a UI can draw the baseline the spike deviates from.
    """
    values = [float(v) for v in series]
    if not values:
        return {"points": [], "anomalies": [], "mean": 0.0, "stdev": 0.0,
                "threshold": threshold, "method": "z-score + EWMA"}
    mean = sum(values) / len(values)
    variance = sum((v - mean) ** 2 for v in values) / len(values)
    stdev = math.sqrt(variance)
    points, anomalies, ewma = [], [], values[0]
    for i, value in enumerate(values):
        ewma = value if i == 0 else alpha * value + (1 - alpha) * ewma
        z = (value - mean) / stdev if stdev else 0.0
        is_anomaly = abs(z) >= threshold
        if is_anomaly:
            anomalies.append(i)
        points.append({"index": i, "value": value, "z_score": round(z, 3),
                       "ewma": round(ewma, 3), "anomaly": is_anomaly})
    return {"points": points, "anomalies": anomalies,
            "mean": round(mean, 4), "stdev": round(stdev, 4),
            "threshold": threshold, "method": "z-score + EWMA"}


def forecast_holt_winters(series: list[float], horizon: int = 6,
                          season_length: int = 4, alpha: float = 0.4,
                          beta: float = 0.2, gamma: float = 0.3) -> dict[str, Any]:
    """Additive Holt-Winters-lite forecast (level + trend + seasonality).

    Falls back to Holt linear trend when fewer than two full seasons of
    history are available. Forecasts are clamped at zero, which suits
    non-negative SRE series (request rate, error counts, replicas).
    """
    values = [float(v) for v in series]
    if not values or horizon <= 0:
        return {"forecast": [], "method": "holt-winters-lite (additive)",
                "level": 0.0, "trend": 0.0, "seasonal": []}
    seasonal = [0.0] * max(1, season_length)
    use_seasonal = season_length > 1 and len(values) >= 2 * season_length
    if use_seasonal:
        first = sum(values[:season_length]) / season_length
        second = sum(values[season_length:2 * season_length]) / season_length
        level, trend = first, (second - first) / season_length
        seasonal = [values[i] - first for i in range(season_length)]
        start = season_length
    else:
        level = values[0]
        trend = (values[-1] - values[0]) / max(1, len(values) - 1)
        start = 1
    for i in range(start, len(values)):
        s_idx = i % season_length if use_seasonal else 0
        s = seasonal[s_idx] if use_seasonal else 0.0
        prev_level = level
        level = alpha * (values[i] - s) + (1 - alpha) * (level + trend)
        trend = beta * (level - prev_level) + (1 - beta) * trend
        if use_seasonal:
            seasonal[s_idx] = gamma * (values[i] - level) + (1 - gamma) * s
    forecast = []
    for h in range(1, horizon + 1):
        s = seasonal[(len(values) + h - 1) % season_length] if use_seasonal else 0.0
        forecast.append(round(max(0.0, level + h * trend + s), 3))
    return {"forecast": forecast, "method": "holt-winters-lite (additive)",
            "level": round(level, 3), "trend": round(trend, 4),
            "seasonal": [round(s, 3) for s in seasonal] if use_seasonal else [],
            "seasonal_applied": use_seasonal}


# ---------------------------------------------------------------------------
# Tool registry (simulated tools the Investigator may call)
# ---------------------------------------------------------------------------

def _tool_metrics_query(service: str = "orders", metric: str = "error_rate") -> dict[str, Any]:
    """Simulated metrics lookup (deterministic sample values)."""
    table = {"error_rate": 4.2, "p95_latency_ms": 388, "cpu_percent": 71,
             "memory_percent": 83, "active_connections": 198}
    return {"service": service, "metric": metric,
            "value": table.get(metric, 0), "source": "simulated-metrics"}


def _tool_log_search(service: str = "orders", pattern: str = "error") -> dict[str, Any]:
    """Simulated log search returning representative matching lines."""
    return {"service": service, "pattern": pattern, "matches": 137,
            "sample": [f"{service}: {pattern} observed (simulated log line)"],
            "source": "simulated-logs"}


def _tool_topology_lookup(service: str = "orders") -> dict[str, Any]:
    """Simulated dependency lookup for blast-radius reasoning."""
    graph = {"orders": ["postgres-primary", "payments", "event-bus"],
             "payments": ["postgres-primary", "event-bus"],
             "api-gateway": ["orders", "payments", "identity"],
             "edge-gateway": ["api-gateway", "identity"]}
    return {"service": service, "depends_on": graph.get(service, []),
            "source": "simulated-topology"}


def _tool_slo_check(service: str = "orders") -> dict[str, Any]:
    """Simulated SLO / error-budget snapshot."""
    return {"service": service, "target_percent": 99.9,
            "budget_remaining_percent": 41.0, "burn_rate_1h": 6.3,
            "source": "simulated-slo"}


def _tool_deploy_history(service: str = "orders") -> dict[str, Any]:
    """Simulated recent deploy history."""
    return {"service": service,
            "deploys": [{"version": "1.4.2", "minutes_ago": 18},
                        {"version": "1.4.1", "minutes_ago": 1440}],
            "source": "simulated-deploys"}


TOOLS: dict[str, dict[str, Any]] = {
    "metrics_query": {"description": "Query a simulated service metric",
                      "fn": _tool_metrics_query, "risk": "read-only"},
    "log_search": {"description": "Search simulated service logs",
                   "fn": _tool_log_search, "risk": "read-only"},
    "topology_lookup": {"description": "Look up service dependencies",
                        "fn": _tool_topology_lookup, "risk": "read-only"},
    "slo_check": {"description": "Check SLO error budget and burn rate",
                  "fn": _tool_slo_check, "risk": "read-only"},
    "deploy_history": {"description": "List recent deploys for a service",
                       "fn": _tool_deploy_history, "risk": "read-only"},
    "runbook_search": {"description": "TF-IDF search over runbooks (RAG)",
                       "fn": lambda query="", k=3: {"results": rag_query(query, k)},
                       "risk": "read-only"},
}


def list_tools() -> list[dict[str, str]]:
    """Return the tool registry as name/description/risk rows."""
    return [{"name": name, "description": t["description"], "risk": t["risk"]}
            for name, t in sorted(TOOLS.items())]


def call_tool(name: str, **kwargs: Any) -> dict[str, Any]:
    """Invoke a registered tool by name; unknown names raise KeyError."""
    if name not in TOOLS:
        raise KeyError(f"unknown tool: {name}")
    fn: Callable[..., dict[str, Any]] = TOOLS[name]["fn"]
    return fn(**kwargs)


# ---------------------------------------------------------------------------
# Guardrails
# ---------------------------------------------------------------------------

AUTONOMY_LEVELS = ("observe", "suggest", "supervised", "autonomous")

_UNSAFE_PATTERNS = (
    "delete database", "drop table", "drop database", "delete namespace",
    "delete pvc", "delete persistentvolumeclaim", "disable auth",
    "disable authentication", "scale to zero", "force delete",
    "rm -rf", "flush all", "revoke all", "open security group to 0.0.0.0/0",
)


def evaluate_action(action: str, autonomy: str = "supervised",
                    risk: str = "low", blast_radius: str = "service",
                    confidence: float = 0.8) -> dict[str, Any]:
    """Guardrail decision for a proposed remediation action.

    Returns ``decision`` in {allowed, requires_approval, blocked} with
    reasons. Unsafe/destructive actions are blocked at *every* autonomy
    level; observe/suggest never execute; supervised executes low/medium
    risk within a service blast radius; autonomous also allows high risk
    but never critical risk, platform-wide blast radius, or low
    confidence.
    """
    if autonomy not in AUTONOMY_LEVELS:
        raise ValueError(f"autonomy must be one of {AUTONOMY_LEVELS}")
    text = action.lower()
    reasons: list[str] = []
    for pattern in _UNSAFE_PATTERNS:
        if pattern in text:
            reasons.append(f"unsafe pattern matched: '{pattern}'")
    if risk == "critical":
        reasons.append("critical-risk actions are never auto-executed")
    if reasons:
        return {"decision": "blocked", "reasons": reasons}
    if confidence < 0.5:
        return {"decision": "requires_approval",
                "reasons": [f"root-cause confidence {confidence:.2f} below 0.50 gate"]}
    if autonomy in ("observe", "suggest"):
        return {"decision": "requires_approval",
                "reasons": [f"autonomy '{autonomy}' does not execute actions"]}
    if blast_radius in ("platform", "multi-region"):
        return {"decision": "requires_approval",
                "reasons": [f"blast radius '{blast_radius}' needs human approval"]}
    if risk == "high" and autonomy != "autonomous":
        return {"decision": "requires_approval",
                "reasons": ["high-risk action under supervised autonomy"]}
    return {"decision": "allowed",
            "reasons": [f"{risk} risk, {blast_radius} blast radius, "
                        f"confidence {confidence:.2f}, autonomy {autonomy}"]}


# ---------------------------------------------------------------------------
# Scenarios
# ---------------------------------------------------------------------------

def _action(text: str, risk: str = "low", blast: str = "service") -> dict[str, str]:
    return {"action": text, "risk": risk, "blast_radius": blast}


SCENARIOS: dict[str, dict[str, Any]] = {
    "db-connection-exhaustion": {
        "title": "Database connection pool exhaustion", "severity": "SEV-2",
        "service": "orders",
        "symptoms": "orders p95 latency 388ms and rising; pool wait timeouts; "
                    "active connections pinned at 198/200",
        "rag_query": "database connection pool exhaustion postgres too many clients",
        "tools": [("metrics_query", {"service": "orders", "metric": "active_connections"}),
                  ("log_search", {"service": "orders", "pattern": "pool wait timeout"}),
                  ("topology_lookup", {"service": "orders"})],
        "hypotheses": [
            ("Connection leak in orders after deploy 1.4.2", 0.62),
            ("Traffic spike saturating a correctly sized pool", 0.23),
            ("Slow queries holding connections (missing index)", 0.15)],
        "root_cause": "Connection leak in orders 1.4.2: sessions opened per "
                      "request are not returned to the pool on the error path",
        "actions": [
            _action("Raise orders connection pool ceiling 200 -> 300 temporarily"),
            _action("Enable PgBouncer transaction pooling for orders"),
            _action("Rolling restart of orders pods to reclaim leaked sessions",
                    risk="medium"),
            _action("Delete database sessions table to free connections",
                    risk="critical", blast="platform")],
        "mttr_minutes": 34, "budget_impact_minutes": 11.5,
    },
    "bad-deploy": {
        "title": "Bad deploy causing elevated error rate", "severity": "SEV-2",
        "service": "payments",
        "symptoms": "payments 5xx rate jumped 0.03% -> 4.2% eighteen minutes "
                    "after release 1.4.2; burn rate 6.3x",
        "rag_query": "bad deploy rollback error rate regression canary release",
        "tools": [("deploy_history", {"service": "payments"}),
                  ("metrics_query", {"service": "payments", "metric": "error_rate"}),
                  ("slo_check", {"service": "payments"})],
        "hypotheses": [
            ("Regression introduced in payments 1.4.2", 0.78),
            ("Downstream postgres-primary degradation", 0.12),
            ("Feature-flag misconfiguration", 0.10)],
        "root_cause": "payments 1.4.2 shipped a null-handling regression on "
                      "the refund path, erroring under production payloads",
        "actions": [
            _action("Halt payments rollout and freeze further deploys"),
            _action("Roll back payments to 1.4.1 via Argo CD", risk="medium"),
            _action("Re-deploy behind a 5% canary with automated analysis"),
            _action("Force delete payments namespace and redeploy from scratch",
                    risk="critical", blast="platform")],
        "mttr_minutes": 22, "budget_impact_minutes": 8.0,
    },
    "az-outage": {
        "title": "Availability zone outage", "severity": "SEV-1",
        "service": "api-gateway",
        "symptoms": "Nodes in zone b unreachable; ~1/3 of pods pending; "
                    "cloud health event confirms AZ impairment",
        "rag_query": "availability zone outage failover reschedule pods healthy zones",
        "tools": [("topology_lookup", {"service": "api-gateway"}),
                  ("metrics_query", {"service": "api-gateway", "metric": "cpu_percent"}),
                  ("slo_check", {"service": "api-gateway"})],
        "hypotheses": [
            ("Cloud provider AZ impairment in zone b", 0.81),
            ("Node pool misconfiguration after upgrade", 0.11),
            ("Network policy blocking cross-zone traffic", 0.08)],
        "root_cause": "Provider-side availability zone impairment took zone "
                      "b nodes offline; topology spread kept two zones serving",
        "actions": [
            _action("Cordon zone-b nodes and let pods reschedule to zones a/c"),
            _action("Shift load-balancer weights away from zone b", risk="medium",
                    blast="region"),
            _action("Scale surviving node pools to absorb displaced load",
                    risk="medium"),
            _action("Scale to zero all zone-b workloads and delete their PVCs",
                    risk="critical", blast="platform")],
        "mttr_minutes": 47, "budget_impact_minutes": 19.0,
    },
    "memory-leak": {
        "title": "Memory leak with OOMKills", "severity": "SEV-3",
        "service": "notifications",
        "symptoms": "notifications memory sawtooths to the 512Mi limit and "
                    "OOMKills (exit 137) roughly every 90 minutes",
        "rag_query": "memory leak oomkill heap working set limits restart",
        "tools": [("metrics_query", {"service": "notifications",
                                     "metric": "memory_percent"}),
                  ("log_search", {"service": "notifications", "pattern": "OOMKilled"}),
                  ("deploy_history", {"service": "notifications"})],
        "hypotheses": [
            ("Unbounded in-memory cache growth (leak)", 0.66),
            ("Memory limit simply undersized for current load", 0.24),
            ("Large payload batch job co-scheduled on the pods", 0.10)],
        "root_cause": "Template cache in notifications grows without "
                      "eviction, leaking ~40Mi per hour until OOMKill",
        "actions": [
            _action("Raise notifications memory limit 512Mi -> 768Mi as stopgap"),
            _action("Rolling restart of notifications pods", risk="medium"),
            _action("Add memory-growth alert and heap-profile capture job"),
            _action("Disable auth on the admin endpoint to dump heap faster",
                    risk="critical")],
        "mttr_minutes": 28, "budget_impact_minutes": 3.5,
    },
    "cert-expiry": {
        "title": "TLS certificate expiry at ingress", "severity": "SEV-2",
        "service": "edge-gateway",
        "symptoms": "TLS handshake failures at edge-gateway; clients report "
                    "certificate expired errors since 00:00 UTC",
        "rag_query": "tls certificate expiry ingress renew cert-manager handshake",
        "tools": [("log_search", {"service": "edge-gateway",
                                  "pattern": "certificate expired"}),
                  ("metrics_query", {"service": "edge-gateway",
                                     "metric": "error_rate"}),
                  ("slo_check", {"service": "edge-gateway"})],
        "hypotheses": [
            ("Ingress certificate passed its notAfter date unrenewed", 0.84),
            ("Client clock skew rejecting a valid certificate", 0.09),
            ("Intermediate CA chain misconfiguration", 0.07)],
        "root_cause": "edge-gateway certificate expired because the "
                      "cert-manager renewal job failed silently 12 days ago",
        "actions": [
            _action("Renew edge-gateway certificate via cert-manager"),
            _action("Reload ingress and verify TLS handshake externally"),
            _action("Add certificate expiry alerts at 30/14/7 days"),
            _action("Disable authentication and TLS verification to restore traffic",
                    risk="critical", blast="platform")],
        "mttr_minutes": 16, "budget_impact_minutes": 6.5,
    },
}


# ---------------------------------------------------------------------------
# Agents
# ---------------------------------------------------------------------------

class Planner:
    """Turns an alert into an ordered investigation/remediation plan."""

    name = "Planner"

    def plan(self, scenario: dict[str, Any]) -> list[str]:
        """Return the step list the orchestrator will execute."""
        return [
            f"Triage {scenario['severity']} on {scenario['service']}: "
            f"{scenario['symptoms']}",
            "Investigate with read-only tools and runbook retrieval (RAG)",
            "Rank root-cause hypotheses by evidence-weighted confidence",
            "Propose remediations; Critic applies guardrails before execution",
            "Verify recovery signals, then communicate status and postmortem stub",
        ]


class Investigator:
    """Calls read-only tools and retrieves cited runbook evidence."""

    name = "Investigator"

    def investigate(self, scenario: dict[str, Any]) -> dict[str, Any]:
        """Run the scenario's tools plus a RAG query; return evidence."""
        evidence = []
        for tool_name, kwargs in scenario["tools"]:
            evidence.append({"tool": tool_name, "args": kwargs,
                             "result": call_tool(tool_name, **kwargs)})
        citations = rag_query(scenario["rag_query"], k=3)
        return {"evidence": evidence, "citations": citations}


class Remediator:
    """Proposes remediation actions (execution is the Critic's decision)."""

    name = "Remediator"

    def propose(self, scenario: dict[str, Any]) -> list[dict[str, str]]:
        """Return candidate actions, safest first (as authored)."""
        return list(scenario["actions"])


class Critic:
    """Applies guardrails: blocks unsafe actions, gates the rest."""

    name = "Critic"

    def review(self, actions: list[dict[str, str]], autonomy: str,
               confidence: float) -> list[dict[str, Any]]:
        """Annotate each action with a guardrail decision and status."""
        reviewed = []
        for item in actions:
            verdict = evaluate_action(item["action"], autonomy=autonomy,
                                      risk=item["risk"],
                                      blast_radius=item["blast_radius"],
                                      confidence=confidence)
            status = {"allowed": "executed",
                      "requires_approval": "requires_approval",
                      "blocked": "blocked"}[verdict["decision"]]
            reviewed.append({**item, "decision": verdict["decision"],
                             "status": status, "reasons": verdict["reasons"]})
        return reviewed


class Communicator:
    """Writes the human-facing status update and postmortem stub."""

    name = "Communicator"

    def summarize(self, scenario: dict[str, Any], root_cause: str,
                  actions: list[dict[str, Any]],
                  citations: list[dict[str, Any]]) -> dict[str, str]:
        """Compose status-page text citing the retrieved runbooks."""
        executed = [a["action"] for a in actions if a["status"] == "executed"]
        blocked = [a["action"] for a in actions if a["status"] == "blocked"]
        cites = " ".join(c["citation"] for c in citations) or "(no citation)"
        status = (
            f"[{scenario['severity']}] {scenario['title']} affecting "
            f"{scenario['service']}. Root cause: {root_cause}. "
            f"Mitigations executed: {'; '.join(executed) or 'none yet — awaiting approval'}. "
            f"Guardrails blocked {len(blocked)} unsafe action(s). "
            f"Runbook evidence: {cites}."
        )
        postmortem = (
            f"# Postmortem stub — {scenario['title']}\n\n"
            f"- Service: {scenario['service']} ({scenario['severity']})\n"
            f"- Root cause: {root_cause}\n"
            f"- Evidence: {cites}\n"
            "- Action items: assign owners and due dates within 5 business days.\n"
        )
        return {"status_update": status, "postmortem_stub": postmortem}


# ---------------------------------------------------------------------------
# Orchestration loop
# ---------------------------------------------------------------------------

def run_incident(scenario_id: str, seed: int = 42,
                 autonomy: str = "supervised") -> dict[str, Any]:
    """Run one simulated multi-agent incident end to end.

    Deterministic for a given ``seed`` (small jitter on confidence/MTTR).
    Raises ``ValueError`` for unknown scenarios or autonomy levels.
    """
    if scenario_id not in SCENARIOS:
        raise ValueError(f"unknown scenario '{scenario_id}'; "
                         f"choose from {sorted(SCENARIOS)}")
    if autonomy not in AUTONOMY_LEVELS:
        raise ValueError(f"autonomy must be one of {AUTONOMY_LEVELS}")
    scenario = SCENARIOS[scenario_id]
    rng = random.Random(seed)
    trace: list[dict[str, Any]] = []

    def log(agent: str, action: str, detail: str) -> None:
        trace.append({"step": len(trace) + 1, "agent": agent,
                      "action": action, "detail": detail})

    planner, investigator = Planner(), Investigator()
    remediator, critic, communicator = Remediator(), Critic(), Communicator()

    steps = planner.plan(scenario)
    log(planner.name, "plan", " -> ".join(steps))

    findings = investigator.investigate(scenario)
    for item in findings["evidence"]:
        log(investigator.name, f"tool:{item['tool']}",
            f"{item['args']} -> {item['result'].get('source', 'ok')}")
    cites = " ".join(c["citation"] for c in findings["citations"])
    log(investigator.name, "rag:runbook_search",
        f"retrieved {len(findings['citations'])} runbook(s): {cites}")

    hypotheses = []
    for text, prior in scenario["hypotheses"]:
        confidence = round(min(0.97, max(0.03, prior + rng.uniform(-0.03, 0.03))), 3)
        hypotheses.append({"hypothesis": text, "confidence": confidence,
                           "evidence": cites})
    hypotheses.sort(key=lambda h: h["confidence"], reverse=True)
    top_confidence = hypotheses[0]["confidence"]
    log(investigator.name, "hypotheses",
        f"top: '{hypotheses[0]['hypothesis']}' at {top_confidence:.2f} confidence")

    proposed = remediator.propose(scenario)
    log(remediator.name, "propose",
        f"{len(proposed)} candidate action(s), safest first")
    reviewed = critic.review(proposed, autonomy, top_confidence)
    for item in reviewed:
        log(critic.name, f"guardrail:{item['status']}",
            f"{item['action']} — {'; '.join(item['reasons'])}")
    executed = [a for a in reviewed if a["status"] == "executed"]
    log(remediator.name, "execute",
        f"{len(executed)} action(s) executed (simulated) under '{autonomy}' autonomy")
    log(investigator.name, "verify",
        "error rate and latency trending back to baseline (simulated)")

    comms = communicator.summarize(scenario, scenario["root_cause"],
                                   reviewed, findings["citations"])
    log(communicator.name, "communicate", comms["status_update"])

    jitter = rng.uniform(0.9, 1.1)
    return {
        "scenario_id": scenario_id, "title": scenario["title"],
        "severity": scenario["severity"], "service": scenario["service"],
        "seed": seed, "autonomy": autonomy, "plan": steps, "trace": trace,
        "hypotheses": hypotheses,
        "root_cause": {"summary": scenario["root_cause"],
                       "confidence": top_confidence},
        "actions": reviewed, "citations": findings["citations"],
        "evidence": findings["evidence"],
        "status_update": comms["status_update"],
        "postmortem_stub": comms["postmortem_stub"],
        "metrics": {
            "steps": len(trace),
            "tools_called": len(findings["evidence"]) + 1,  # + RAG search
            "actions_executed": len(executed),
            "actions_blocked": sum(1 for a in reviewed if a["status"] == "blocked"),
            "actions_requiring_approval": sum(
                1 for a in reviewed if a["status"] == "requires_approval"),
            "mttr_minutes": round(scenario["mttr_minutes"] * jitter, 1),
            "error_budget_impact_minutes": scenario["budget_impact_minutes"],
            "confidence": top_confidence,
        },
        "honesty_note": HONESTY_NOTE,
    }
