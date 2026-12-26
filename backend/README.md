# AegisAI API + AI layer (backend)

FastAPI service behind the AegisAI SRE platform console, plus the
stdlib-only AI layer (`agents.py`, `mcp_server.py`). It exposes
the console's SRE calculations as an API so they can be reused from CI,
runbooks, and other services. **Stateless, no external calls** — topology
and metrics endpoints return clearly-labelled sample data, not live
telemetry.

Author: Subhasis Nanda ([@Subhasis0007](https://github.com/Subhasis0007))

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/healthz` | Liveness: process is up (+ version, uptime) |
| GET | `/readyz` | Readiness: safe to receive traffic |
| GET | `/api/v1/topology` | 8 sample services, dependency edges, health summary |
| GET | `/api/v1/metrics-summary` | Aggregates derived from the sample topology |
| POST | `/api/v1/slo` | Error-budget math + multi-window burn-rate alert thresholds |
| POST | `/api/v1/policy/evaluate` | Score a deployment spec against 11 policy rules |
| POST | `/api/v1/chaos/estimate` | Estimate recovery time / SLO budget impact of a fault |

Interactive docs: `/docs` (OpenAPI) once running.

### Examples

```bash
curl -s localhost:8000/api/v1/topology | head -c 400

curl -s -X POST localhost:8000/api/v1/slo -H 'Content-Type: application/json' \
  -d '{"target_percent": 99.9, "window_days": 30, "downtime_minutes": 10}'
# -> error_budget_minutes: 43.2, budget_remaining_minutes: 33.2, status: healthy

curl -s -X POST localhost:8000/api/v1/policy/evaluate \
  -H 'Content-Type: application/json' \
  -d '{"name":"api","image":"acraegisops.azurecr.io/api:1.4.2","replicas":3,
       "run_as_non_root":true,"run_as_user":10001,
       "read_only_root_filesystem":true,"allow_privilege_escalation":false,
       "capabilities_drop":["ALL"],"cpu_request":"250m","memory_request":"256Mi",
       "cpu_limit":"500m","memory_limit":"512Mi","liveness_probe":true,
       "readiness_probe":true,"labels":{"app":"api","owner":"platform"}}'
```

## Run

```bash
# Local (Python 3.12+)
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
uvicorn main:app --reload --port 8000

# Docker (multi-stage, non-root uid 10001, HEALTHCHECK on /healthz)
docker build -t aegisops-api .
docker run --rm -p 8000:8000 aegisops-api
```

## AI layer: agents.py + mcp_server.py (stdlib only, simulated/local)

`agents.py` — multi-agent incident orchestration (Planner, Investigator,
Remediator, Critic, Communicator), tool registry, guardrails, TF-IDF
runbook RAG with citations, z-score/EWMA anomaly detection and
Holt-Winters-lite forecasting. No external dependencies, no LLM call, no
live telemetry.

```python
import agents
result = agents.run_incident("bad-deploy", seed=42, autonomy="supervised")
print(result["root_cause"], result["metrics"])
print(agents.rag_query("postgres connection pool exhaustion", k=3))
print(agents.detect_anomalies([10, 11, 10, 9, 10, 95, 10]))
print(agents.forecast_holt_winters([100, 120, 90, 80] * 3, horizon=6))
```

Scenarios: `db-connection-exhaustion`, `bad-deploy`, `az-outage`,
`memory-leak`, `cert-expiry`. Autonomy: `observe`, `suggest`,
`supervised`, `autonomous` — unsafe actions are blocked at every level.

`mcp_server.py` — MCP-style JSON-RPC 2.0 server over stdio (following the
Model Context Protocol shape; written from scratch on the stdlib, not an
official SDK) exposing `slo_error_budget`, `topology_health`,
`policy_evaluate`, `incident_run`, `runbook_search`, `anomaly_detect`:

```bash
python3 mcp_server.py   # one JSON-RPC request per line on stdin
# {"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}
# {"jsonrpc":"2.0","id":2,"method":"tools/list"}
# {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"runbook_search","arguments":{"query":"certificate expiry"}}}
```

Design and limitations: [../docs/ai-architecture.md](../docs/ai-architecture.md).

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8000` | Listen port (Docker CMD) |
| `LOG_LEVEL` | `INFO` | Structured JSON logs to stdout |
| `CORS_ORIGINS` | `*` | Comma-separated allow-list; tighten in production |
| `APP_VERSION` | `1.0.0` | Reported by `/healthz` and OpenAPI |

## Tests

```bash
pip install pytest httpx   # test-only, deliberately not in requirements.txt
python -m pytest tests/ -q
```

## Design notes

- **Liveness ≠ readiness.** `/healthz` never checks dependencies, so a
  downstream outage cannot restart-loop every pod; dependency checks belong
  in `/readyz` if a datastore is ever added.
- **Policy rules mirror the platform policy** (see
  `../docs/adr/0003-policy-as-code-kyverno.md`): pinned images, non-root,
  read-only root FS, dropped capabilities, requests/limits, probes,
  ≥2 replicas, standard labels, no privileged/host-network. Critical/high
  failures produce `admission: deny`.
- **Burn-rate thresholds** follow the Google SRE Workbook multi-window
  alerting table and match `../observability/prometheus-rules.yaml`.
- Every response carries an `x-request-id`; logs are single-line JSON with
  method, path, status, and duration for Log Analytics / CloudWatch.
