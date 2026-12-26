# Observability — AegisOps

Metrics, alerts, and dashboards for the AegisOps API, built around one
idea: **alert on user impact (SLO burn), not on causes.** CPU and restarts
are diagnostics; the page fires when the error budget is burning fast
enough to matter.

## Contents

| File | What it is |
|---|---|
| [`prometheus-rules.yaml`](prometheus-rules.yaml) | PrometheusRule: error-ratio recording rules + multi-window burn-rate alerts + workload alerts (crashloop, replicas, HPA saturation, p95 latency) |
| [`grafana-dashboard.json`](grafana-dashboard.json) | Importable Grafana dashboard: availability, budget remaining, burn rate, p95 latency, error rate by service, replicas, CPU/memory |

## SLO and alert thresholds

Availability SLO **99.9% over 30 days** = 43.2 minutes of error budget.
Burn-rate alerts follow the Google SRE Workbook multi-window table and
match the backend (`POST /api/v1/slo` returns the same thresholds):

| Severity | Burn rate | Long / short window | Budget consumed | Meaning |
|---|---|---|---|---|
| page | 14.4× | 1h / 5m | 2% in 1 hour | Fast burn — act now |
| page | 6× | 6h / 30m | 5% in 6 hours | Sustained burn |
| ticket | 3× | 1d / 2h | 10% in 1 day | Chronic errors |
| ticket | 1× | 3d / 6h | 10% in 3 days | On pace to exhaust |

The two-window condition (long **and** short) is what keeps these alerts
both fast and quiet: the short window confirms the problem is still
happening, so alerts auto-resolve when it stops.

## Prerequisites / assumptions

- **Prometheus** scraping an HTTP exporter for the service that exposes
  `http_requests_total{job="aegisops", code, service}` and
  `http_request_duration_seconds_bucket{job="aegisops", service, le}`
  (ingress-nginx, a service-mesh sidecar, or app instrumentation — adjust
  the selectors in the rules to your scrape config).
- **kube-state-metrics** for deployment/HPA/pod metrics, and cAdvisor
  (built into kubelet) for container CPU/memory.
- On AKS, Container Insights already ships logs/metrics to Log Analytics
  (see `infra/terraform/azure/`); use Azure Monitor managed Prometheus +
  Grafana, or self-host kube-prometheus-stack. On EKS the equivalent is
  Amazon Managed Prometheus/Grafana or the same Helm stack — the rules
  and dashboard are identical either way.

## Install

```bash
# Alerts (Prometheus Operator). Add the label your Prometheus selects on
# (e.g. release: kube-prometheus) if ruleSelector requires it.
kubectl apply -f observability/prometheus-rules.yaml

# Dashboard: Grafana UI -> Dashboards -> New -> Import -> upload
# grafana-dashboard.json, pick your Prometheus datasource.
# Or provision it: mount the JSON into Grafana's dashboard provider path.
```

## Logs and traces

- The API emits single-line **JSON logs** with `request_id`, method, path,
  status, and duration — query them in Log Analytics (KQL) or CloudWatch
  Logs Insights by `request_id` to follow one request end to end.
- Every response returns `x-request-id`; propagate it from the edge so a
  user report can be tied to exact log lines.
- Distributed tracing (OpenTelemetry -> Azure Monitor / X-Ray / Tempo) is
  the next step when the API gains real downstream dependencies; today it
  is stateless, so logs + metrics are sufficient. That is a deliberate
  trade-off, not an oversight.

## Runbooks

Every alert annotation links to [`docs/runbooks.md`](../docs/runbooks.md)
(RB-1 burn rate, RB-2 crashloop, RB-3 deployment not converging,
RB-4 HPA saturation, RB-5 high latency). An alert without a runbook is a
bug — file it as one.
