"""
AegisOps API — SRE Command Center backend.

Author: Subhasis Nanda (GitHub: Subhasis0007)

A small, dependency-light FastAPI service that mirrors the calculations
performed client-side by the static AegisOps console (calculators.js /
platform.js), so the same logic can be exercised from CI, runbooks, or
other services. It makes no external calls and holds no state: topology
and metrics are representative sample data, clearly labelled as such,
and every POST endpoint is a pure function of its request body.

Run locally:
    uvicorn main:app --reload --port 8000
    # or: docker build -t aegisops-api . && docker run -p 8000:8000 aegisops-api
"""

from __future__ import annotations

import json
import logging
import os
import time
import uuid
from enum import Enum
from typing import Any

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator

# ---------------------------------------------------------------------------
# Structured (JSON) logging — one line per event, parseable by Log Analytics /
# CloudWatch Logs Insights without a custom parser.
# ---------------------------------------------------------------------------

class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S%z"),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        for key in ("request_id", "method", "path", "status", "duration_ms"):
            if hasattr(record, key):
                payload[key] = getattr(record, key)
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return json.dumps(payload)


_handler = logging.StreamHandler()
_handler.setFormatter(JsonFormatter())
logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), handlers=[_handler])
logger = logging.getLogger("aegisops.api")

APP_VERSION = os.getenv("APP_VERSION", "1.0.0")
STARTED_AT = time.time()

app = FastAPI(
    title="AegisOps API",
    description=(
        "SRE calculations for the AegisOps Command Center: service topology, "
        "SLO error budgets, deployment policy evaluation, and chaos impact "
        "estimation. Stateless; sample topology/metrics are illustrative."
    ),
    version=APP_VERSION,
)

# The static console is served from GitHub Pages / a CDN, so the API must
# accept cross-origin GET/POST. Tighten CORS_ORIGINS in real deployments.
_origins = [o.strip() for o in os.getenv("CORS_ORIGINS", "*").split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origins,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)


@app.middleware("http")
async def log_requests(request: Request, call_next):
    request_id = request.headers.get("x-request-id", str(uuid.uuid4()))
    start = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:  # pragma: no cover - defensive; FastAPI handles most errors
        logger.exception("unhandled error", extra={"request_id": request_id,
                                                    "method": request.method,
                                                    "path": request.url.path})
        return JSONResponse(status_code=500, content={"detail": "internal error",
                                                       "request_id": request_id})
    response.headers["x-request-id"] = request_id
    logger.info(
        "request completed",
        extra={
            "request_id": request_id,
            "method": request.method,
            "path": request.url.path,
            "status": response.status_code,
            "duration_ms": round((time.perf_counter() - start) * 1000, 2),
        },
    )
    return response


# ---------------------------------------------------------------------------
# Health / readiness — deliberately different: /healthz only proves the
# process is up (liveness), /readyz proves it can serve traffic (readiness).
# ---------------------------------------------------------------------------

@app.get("/healthz", tags=["ops"])
def healthz() -> dict[str, Any]:
    return {"status": "ok", "version": APP_VERSION,
            "uptime_seconds": round(time.time() - STARTED_AT, 1)}


@app.get("/readyz", tags=["ops"])
def readyz() -> dict[str, Any]:
    # No downstream dependencies to probe (stateless by design); if a real
    # datastore is added, check it here — never in /healthz, or a datastore
    # outage would restart-loop every pod.
    checks = {"process": "ok", "dependencies": "none (stateless)"}
    return {"status": "ready", "checks": checks}


# ---------------------------------------------------------------------------
# Topology — representative sample of the platform the console visualises.
# ---------------------------------------------------------------------------

class ServiceHealth(str, Enum):
    healthy = "healthy"
    degraded = "degraded"
    down = "down"


class Service(BaseModel):
    name: str
    tier: str = Field(description="edge | api | domain | data | platform")
    owner: str
    replicas: int
    health: ServiceHealth
    slo_target_percent: float
    error_rate_percent: float
    p95_latency_ms: int
    depends_on: list[str] = []


TOPOLOGY: list[Service] = [
    Service(name="edge-gateway", tier="edge", owner="platform", replicas=3,
            health=ServiceHealth.healthy, slo_target_percent=99.95,
            error_rate_percent=0.02, p95_latency_ms=84,
            depends_on=["api-gateway", "identity"]),
    Service(name="api-gateway", tier="api", owner="platform", replicas=3,
            health=ServiceHealth.healthy, slo_target_percent=99.9,
            error_rate_percent=0.05, p95_latency_ms=121,
            depends_on=["orders", "payments", "identity", "notifications"]),
    Service(name="identity", tier="domain", owner="identity-team", replicas=2,
            health=ServiceHealth.healthy, slo_target_percent=99.95,
            error_rate_percent=0.01, p95_latency_ms=63,
            depends_on=["postgres-primary"]),
    Service(name="orders", tier="domain", owner="commerce", replicas=4,
            health=ServiceHealth.degraded, slo_target_percent=99.9,
            error_rate_percent=0.42, p95_latency_ms=388,
            depends_on=["postgres-primary", "payments", "event-bus"]),
    Service(name="payments", tier="domain", owner="commerce", replicas=3,
            health=ServiceHealth.healthy, slo_target_percent=99.95,
            error_rate_percent=0.03, p95_latency_ms=210,
            depends_on=["postgres-primary", "event-bus"]),
    Service(name="notifications", tier="domain", owner="platform", replicas=2,
            health=ServiceHealth.healthy, slo_target_percent=99.5,
            error_rate_percent=0.18, p95_latency_ms=150,
            depends_on=["event-bus"]),
    Service(name="postgres-primary", tier="data", owner="data-team", replicas=2,
            health=ServiceHealth.healthy, slo_target_percent=99.95,
            error_rate_percent=0.0, p95_latency_ms=12, depends_on=[]),
    Service(name="event-bus", tier="platform", owner="platform", replicas=3,
            health=ServiceHealth.healthy, slo_target_percent=99.9,
            error_rate_percent=0.04, p95_latency_ms=28, depends_on=[]),
]


@app.get("/api/v1/topology", tags=["platform"])
def topology() -> dict[str, Any]:
    """Sample service graph (8 services) with dependency edges and health."""
    edges = [{"from": s.name, "to": dep} for s in TOPOLOGY for dep in s.depends_on]
    by_health: dict[str, int] = {}
    for s in TOPOLOGY:
        by_health[s.health.value] = by_health.get(s.health.value, 0) + 1
    return {
        "source": "sample-data (illustrative, not live telemetry)",
        "services": [s.model_dump(mode="json") for s in TOPOLOGY],
        "edges": edges,
        "summary": {"total": len(TOPOLOGY), "by_health": by_health},
    }


@app.get("/api/v1/metrics-summary", tags=["platform"])
def metrics_summary() -> dict[str, Any]:
    """Aggregates derived from the sample topology (not live telemetry)."""
    total_replicas = sum(s.replicas for s in TOPOLOGY)
    weighted_error = (
        sum(s.error_rate_percent * s.replicas for s in TOPOLOGY) / total_replicas
        if total_replicas else 0.0
    )
    worst = max(TOPOLOGY, key=lambda s: s.error_rate_percent)
    slowest = max(TOPOLOGY, key=lambda s: s.p95_latency_ms)
    return {
        "source": "sample-data (illustrative, not live telemetry)",
        "services": len(TOPOLOGY),
        "total_replicas": total_replicas,
        "replica_weighted_error_rate_percent": round(weighted_error, 3),
        "highest_error_rate": {"service": worst.name,
                               "error_rate_percent": worst.error_rate_percent},
        "slowest_p95": {"service": slowest.name, "p95_latency_ms": slowest.p95_latency_ms},
        "degraded_or_down": [s.name for s in TOPOLOGY
                             if s.health is not ServiceHealth.healthy],
    }


# ---------------------------------------------------------------------------
# SLO error budget
# ---------------------------------------------------------------------------

class SloRequest(BaseModel):
    target_percent: float = Field(..., gt=0, lt=100,
                                  description="Availability SLO, e.g. 99.9")
    window_days: int = Field(30, gt=0, le=366)
    downtime_minutes: float = Field(0, ge=0,
                                    description="Downtime already consumed in window")

    @field_validator("target_percent")
    @classmethod
    def _sane_target(cls, v: float) -> float:
        if v < 90:
            raise ValueError("SLO target below 90% is not meaningful for this tool")
        return v


# Multi-window burn-rate alert thresholds (Google SRE Workbook): burn rate is
# how fast the budget is being spent relative to the sustainable rate.
BURN_ALERTS = [
    {"severity": "page", "burn_rate": 14.4, "long_window": "1h", "short_window": "5m",
     "budget_consumed_percent": 2, "meaning": "2% of 30d budget in 1 hour"},
    {"severity": "page", "burn_rate": 6.0, "long_window": "6h", "short_window": "30m",
     "budget_consumed_percent": 5, "meaning": "5% of 30d budget in 6 hours"},
    {"severity": "ticket", "burn_rate": 3.0, "long_window": "1d", "short_window": "2h",
     "budget_consumed_percent": 10, "meaning": "10% of 30d budget in 1 day"},
    {"severity": "ticket", "burn_rate": 1.0, "long_window": "3d", "short_window": "6h",
     "budget_consumed_percent": 10, "meaning": "budget exhausted exactly at window end"},
]


@app.post("/api/v1/slo", tags=["sre"])
def slo(req: SloRequest) -> dict[str, Any]:
    window_minutes = req.window_days * 24 * 60
    budget_minutes = window_minutes * (1 - req.target_percent / 100)
    remaining = budget_minutes - req.downtime_minutes
    consumed_percent = (req.downtime_minutes / budget_minutes * 100) if budget_minutes else 100.0
    achieved = 100 * (1 - req.downtime_minutes / window_minutes)
    # If downtime so far were spread evenly, this is the implied burn rate.
    implied_burn = consumed_percent / 100  # 1.0 == exactly on pace to exhaust
    if remaining < 0:
        status = "breached"
    elif consumed_percent >= 80:
        status = "at-risk"
    elif consumed_percent >= 50:
        status = "watch"
    else:
        status = "healthy"
    return {
        "target_percent": req.target_percent,
        "window_days": req.window_days,
        "window_minutes": window_minutes,
        "error_budget_minutes": round(budget_minutes, 2),
        "error_budget_hours": round(budget_minutes / 60, 3),
        "downtime_minutes": req.downtime_minutes,
        "budget_remaining_minutes": round(remaining, 2),
        "budget_consumed_percent": round(consumed_percent, 2),
        "achieved_availability_percent": round(achieved, 4),
        "implied_burn_rate": round(implied_burn, 3),
        "status": status,
        "burn_rate_alerts": BURN_ALERTS,
        "recommendation": (
            "Freeze non-essential releases until budget recovers."
            if status in ("breached", "at-risk")
            else "Budget is sufficient for normal release cadence."
        ),
    }


# ---------------------------------------------------------------------------
# Deployment policy evaluation — mirrors the console's policy rules and the
# Kyverno-style checks described in docs/adr/0003-policy-as-code-kyverno.md.
# ---------------------------------------------------------------------------

class DeploymentSpec(BaseModel):
    name: str = "app"
    image: str = Field(..., description="Container image reference")
    replicas: int = Field(1, ge=0)
    run_as_non_root: bool = False
    run_as_user: int | None = None
    read_only_root_filesystem: bool = False
    allow_privilege_escalation: bool = True
    capabilities_drop: list[str] = []
    cpu_request: str | None = None
    memory_request: str | None = None
    cpu_limit: str | None = None
    memory_limit: str | None = None
    liveness_probe: bool = False
    readiness_probe: bool = False
    labels: dict[str, str] = {}
    host_network: bool = False
    privileged: bool = False


def _rule(rule_id: str, description: str, passed: bool, severity: str,
          remediation: str) -> dict[str, Any]:
    return {"id": rule_id, "description": description, "passed": passed,
            "severity": severity, "remediation": "" if passed else remediation}


@app.post("/api/v1/policy/evaluate", tags=["platform"])
def evaluate_policy(spec: DeploymentSpec) -> dict[str, Any]:
    image = spec.image
    tag = image.rsplit(":", 1)[-1] if ":" in image.rsplit("/", 1)[-1] else ""
    pinned = bool(tag) and tag != "latest"
    digest_pinned = "@sha256:" in image
    rules = [
        _rule("POL-001", "Image tag is pinned (not :latest / untagged)",
              pinned or digest_pinned, "high",
              "Pin an immutable tag or digest, e.g. app:1.4.2 or app@sha256:..."),
        _rule("POL-002", "Runs as non-root", spec.run_as_non_root
              and spec.run_as_user != 0, "high",
              "Set securityContext.runAsNonRoot=true and a non-zero runAsUser."),
        _rule("POL-003", "Read-only root filesystem", spec.read_only_root_filesystem,
              "medium", "Set readOnlyRootFilesystem=true; mount emptyDir for scratch."),
        _rule("POL-004", "Privilege escalation disabled",
              not spec.allow_privilege_escalation, "high",
              "Set allowPrivilegeEscalation=false."),
        _rule("POL-005", "All Linux capabilities dropped",
              "ALL" in [c.upper() for c in spec.capabilities_drop], "medium",
              "Set capabilities.drop: [ALL]; add back only what is required."),
        _rule("POL-006", "CPU and memory requests set",
              bool(spec.cpu_request and spec.memory_request), "medium",
              "Set resources.requests so the scheduler and HPA can reason."),
        _rule("POL-007", "CPU and memory limits set",
              bool(spec.cpu_limit and spec.memory_limit), "medium",
              "Set resources.limits to bound noisy-neighbour impact."),
        _rule("POL-008", "Liveness and readiness probes defined",
              spec.liveness_probe and spec.readiness_probe, "high",
              "Add both probes; readiness gates traffic, liveness restarts wedged pods."),
        _rule("POL-009", "At least 2 replicas for availability", spec.replicas >= 2,
              "medium", "Run >=2 replicas so a node drain is not an outage."),
        _rule("POL-010", "Standard labels present (app, owner)",
              "app" in spec.labels and "owner" in spec.labels, "low",
              "Label with app.kubernetes.io/name (or app) and owner for cost/alert routing."),
        _rule("POL-011", "Not privileged and no host network",
              not spec.privileged and not spec.host_network, "critical",
              "Remove privileged/hostNetwork; use a dedicated node pool if truly needed."),
    ]
    passed = sum(1 for r in rules if r["passed"])
    score = round(passed / len(rules) * 100)
    blocking = [r["id"] for r in rules
                if not r["passed"] and r["severity"] in ("critical", "high")]
    return {
        "deployment": spec.name,
        "score_percent": score,
        "grade": "A" if score >= 90 else "B" if score >= 75 else "C" if score >= 50 else "D",
        "passed": passed,
        "total": len(rules),
        "admission": "deny" if blocking else "allow",
        "blocking_failures": blocking,
        "rules": rules,
    }


# ---------------------------------------------------------------------------
# Chaos impact estimation — a planning aid, not a blast-radius guarantee.
# ---------------------------------------------------------------------------

class FaultType(str, Enum):
    pod_kill = "pod-kill"
    node_drain = "node-drain"
    az_failure = "az-failure"
    latency_injection = "latency-injection"
    dependency_outage = "dependency-outage"


class ChaosRequest(BaseModel):
    fault: FaultType
    target_service: str
    duration_minutes: float = Field(15, gt=0, le=24 * 60)
    slo_target_percent: float = Field(99.9, gt=90, lt=100)


# Fraction of a service's capacity/traffic assumed affected, and whether the
# platform self-heals without human action. Deliberately conservative.
FAULT_PROFILE: dict[FaultType, dict[str, Any]] = {
    FaultType.pod_kill: {"capacity_loss": 0.34, "self_heals": True,
                          "recovery_minutes": 2,
                          "note": "Replica reschedules; surviving replicas absorb load if HPA headroom exists."},
    FaultType.node_drain: {"capacity_loss": 0.5, "self_heals": True,
                            "recovery_minutes": 8,
                            "note": "Pods reschedule across nodes; PDBs throttle voluntary evictions."},
    FaultType.az_failure: {"capacity_loss": 0.34, "self_heals": False,
                            "recovery_minutes": 45,
                            "note": "Zone-redundant replicas survive; single-AZ stateful tiers are the risk."},
    FaultType.latency_injection: {"capacity_loss": 0.0, "self_heals": True,
                                   "recovery_minutes": 1,
                                   "note": "No capacity loss; watch timeouts, retries, and queue build-up."},
    FaultType.dependency_outage: {"capacity_loss": 1.0, "self_heals": False,
                                   "recovery_minutes": 30,
                                   "note": "Callers degrade unless circuit breakers / fallbacks engage."},
}


@app.post("/api/v1/chaos/estimate", tags=["sre"])
def chaos_estimate(req: ChaosRequest) -> dict[str, Any]:
    profile = FAULT_PROFILE[req.fault]
    target = next((s for s in TOPOLOGY if s.name == req.target_service), None)
    dependents = [s.name for s in TOPOLOGY if req.target_service in s.depends_on]
    # Effective user-facing downtime ≈ duration × capacity loss (a partial
    # loss at 50% for 20 min ≈ 10 min of full-outage budget, worst case).
    effective_downtime = req.duration_minutes * profile["capacity_loss"]
    monthly_budget = 30 * 24 * 60 * (1 - req.slo_target_percent / 100)
    budget_share = effective_downtime / monthly_budget * 100 if monthly_budget else 100.0
    risk = ("high" if budget_share >= 50 or not profile["self_heals"]
            else "medium" if budget_share >= 10 else "low")
    return {
        "fault": req.fault.value,
        "target_service": req.target_service,
        "target_known": target is not None,
        "target_replicas": target.replicas if target else None,
        "direct_dependents": dependents,
        "duration_minutes": req.duration_minutes,
        "assumed_capacity_loss_percent": round(profile["capacity_loss"] * 100),
        "self_heals": profile["self_heals"],
        "estimated_recovery_minutes": profile["recovery_minutes"],
        "effective_downtime_minutes": round(effective_downtime, 2),
        "monthly_error_budget_minutes": round(monthly_budget, 2),
        "budget_consumed_percent": round(budget_share, 2),
        "risk": risk,
        "note": profile["note"],
        "abort_criteria": [
            "Burn-rate page alert fires (see /api/v1/slo thresholds)",
            "Customer-facing error rate exceeds 2x baseline for 5 minutes",
            "A second, unrelated incident is declared during the experiment",
        ],
        "disclaimer": "Planning estimate from stated assumptions, not a guarantee of blast radius.",
    }


@app.get("/", tags=["ops"])
def root() -> dict[str, Any]:
    return {"service": "AegisOps API", "version": APP_VERSION,
            "docs": "/docs", "health": "/healthz"}
