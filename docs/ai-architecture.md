# AegisAI — AI Architecture

**AegisAI — Autonomous Multi-Agent SRE Platform**, by Subhasis Nanda
(Multi-Cloud DevOps/SRE, Azure + AWS, AZ-400, GitHub
[@Subhasis0007](https://github.com/Subhasis0007)).
Live demo: https://subhasis0007.github.io/sre-command-center/

This document describes the AI layer added on top of the AegisOps SRE
platform: a multi-agent incident loop, runbook RAG, classical ML for
anomaly detection/forecasting/log mining, an MCP-style tool server, and a
Kubernetes operator template.

> **Honesty first:** everything here is **simulated/local AI**. The agents
> run deterministic scenario logic in the browser and in stdlib-only
> Python; retrieval is TF-IDF, not embeddings; the "ML" is z-score/EWMA,
> Holt-Winters and Drain-style template mining, not trained models; no
> LLM is called and no live telemetry or infrastructure is touched unless
> you bring your own API key (below). The value is the *architecture* —
> orchestration, tool use, guardrails, citations, evaluation — implemented
> in runnable, tested code rather than slideware.

## 1. Multi-agent design

Five specialised agents, one orchestrated loop. The same design exists in
the browser UI and in `backend/agents.py` (`Planner`, `Investigator`,
`Remediator`, `Critic`, `Communicator`, `run_incident(...)`).

| Agent | Responsibility | Inputs → outputs |
|---|---|---|
| **Planner** | Triage and decompose the incident into ordered steps | alert/scenario → plan |
| **Investigator** | Gather evidence with read-only tools + runbook RAG; rank hypotheses | plan → evidence, citations, hypotheses with confidence |
| **Remediator** | Propose fixes, safest first | root cause → candidate actions (risk, blast radius) |
| **Critic** | Guardrails: block unsafe actions, gate the rest by autonomy/confidence | actions → allowed / requires-approval / blocked |
| **Communicator** | Status update + postmortem stub, citing runbooks | outcome → human-facing text |

```mermaid
flowchart TD
    A[Alert / scenario] --> P[Planner<br/>triage + plan]
    P --> I[Investigator<br/>tools + RAG evidence]
    I --> H{Hypotheses ranked<br/>by confidence}
    H -->|confidence too low| I
    H --> R[Remediator<br/>propose actions, safest first]
    R --> C{Critic guardrails<br/>unsafe? blast radius?<br/>autonomy? confidence?}
    C -->|blocked| X[Rejected + reason logged]
    C -->|requires approval| Q[Human approval queue]
    C -->|allowed| E[Execute - simulated]
    Q -->|approved| E
    E --> V[Verify recovery signals]
    V -->|not recovered| I
    V --> M[Communicator<br/>status + postmortem stub]
    X --> M
```

Five built-in scenarios exercise the loop end to end:
`db-connection-exhaustion`, `bad-deploy`, `az-outage`, `memory-leak`,
`cert-expiry`. Each deliberately includes one **unsafe** proposed action
(e.g. "delete database…", "disable auth…") so the Critic's blocking is
visible in every trace, not just claimed.

### Tool registry

Agents never touch systems directly; they call named, risk-labelled
tools. Investigator tools are all read-only:

| Tool | Purpose | Risk |
|---|---|---|
| `metrics_query` | Service metric snapshot (simulated) | read-only |
| `log_search` | Log pattern search (simulated) | read-only |
| `topology_lookup` | Dependency graph for blast-radius reasoning | read-only |
| `slo_check` | Error budget + burn rate | read-only |
| `deploy_history` | Recent releases for regression correlation | read-only |
| `runbook_search` | TF-IDF RAG over runbooks, returns citations | read-only |

`list_tools()` / `call_tool(name, **kwargs)` in `agents.py` are the
registry API; the MCP server (section 5) exposes the same capabilities
to external clients.

## 2. Guardrails

Autonomy is explicit and graduated — the system never silently escalates:

| Autonomy | Behaviour |
|---|---|
| `observe` | Investigate and report only |
| `suggest` | Propose actions; a human executes |
| `supervised` | Execute low/medium-risk, service-scoped actions; gate the rest |
| `autonomous` | Also execute high-risk actions within blast-radius limits |

Hard rules at **every** level (`evaluate_action` in `agents.py`):

- **Unsafe-pattern blocklist** — destructive phrasing (`delete database`,
  `drop table`, `delete namespace`, `delete pvc`, `disable auth`,
  `scale to zero`, `force delete`, `rm -rf`, …) is blocked outright.
- **Critical risk** is never auto-executed.
- **Blast radius** — platform/multi-region actions always need approval.
- **Confidence gate** — root-cause confidence below 0.50 forces approval,
  so a shaky diagnosis cannot drive automated change.
- Every decision is written to the incident **trace** with its reasons;
  the Communicator reports blocked actions, it does not hide them.

## 3. RAG over runbooks (TF-IDF)

- Corpus: 14 runbooks (`RUNBOOKS` in `agents.py`) covering connection
  pools, rollback, AZ outage, OOMKill, cert expiry, burn-rate response,
  CrashLoopBackOff, CPU throttling, queue lag, DNS, disk pressure,
  secrets rotation, rate limiting and postmortems.
- Method: tokenise (lowercase alphanumeric, small stopword list) →
  smoothed IDF `ln((1+N)/(1+df)) + 1` → cosine similarity between query
  and document TF-IDF vectors.
- **Citations:** every result carries a stable id (`[RB-001]`) and the
  agents cite retrieved runbooks in hypotheses, status updates and the
  postmortem stub — claims are traceable to a source document.
- **Limits vs embeddings:** TF-IDF is lexical. It nails exact terminology
  ("OOMKill", "PgBouncer", "burn rate") with zero dependencies and full
  determinism, but misses paraphrases ("the database is refusing new
  sessions" shares few tokens with RB-001). Embedding retrieval
  (e.g. Azure OpenAI / sentence-transformers + a vector store) is the
  production upgrade; the `rag_query(query, k)` interface would not
  change. Corpus size here (14 docs) also makes IDF statistics coarse —
  fine for a demo, not for a 10k-runbook estate.

## 4. ML methods (classical, local)

| Method | Where | Notes |
|---|---|---|
| **Z-score + EWMA anomaly detection** | `detect_anomalies` | Flags points ≥ threshold σ from the mean; EWMA baseline drawn alongside. Simple and explainable; sensitive to the window chosen. |
| **Isolation-style scoring** (UI) | anomaly module | Isolation-forest *idea* (short average path length = anomalous) approximated locally; not a trained forest. |
| **Holt-Winters-lite forecast** | `forecast_holt_winters` | Additive level+trend+seasonality; falls back to Holt linear trend with <2 seasons of history; clamps at zero for non-negative series. |
| **Drain log mining** (UI) | log intelligence module | Fixed-depth parse tree grouping log lines into templates with variable slots — the Drain algorithm's core idea, for spotting new/rare error templates. |
| **Critical path / blast radius** (UI) | topology module | Longest dependency chain and downstream-impact set over the service graph; graph algorithms, not ML, but they ground agent reasoning about impact. |

All are deterministic, dependency-free and unit-tested (e.g. an injected
spike must be flagged; forecasts must be non-negative and trend-aware).

## 5. MCP-style server

`backend/mcp_server.py` exposes the platform as tools over **JSON-RPC 2.0
on stdio**, following the Model Context Protocol shape: `initialize`,
`tools/list` (with `inputSchema` per tool), `tools/call`
(`content` + `structuredContent` + `isError`), `ping`, proper JSON-RPC
error objects, notifications answered with silence.

Tools: `slo_error_budget`, `topology_health`, `policy_evaluate`,
`incident_run`, `runbook_search`, `anomaly_detect`.

Honesty: it is an **MCP-style implementation written from scratch on the
stdlib**, not built on an official MCP SDK, and it serves simulated/local
data. `handle_request(req) -> dict | None` is the pure core (unit-tested);
`main()` is a thin stdin/stdout loop. Run: `cd backend && python3
mcp_server.py`, then send one JSON request per line.

## 6. Kubernetes operator

`operator/` contains a kopf-style operator template for an `AegisPolicy`
CRD (`aegispolicies.aegisai.io`): continuous posture evaluation
(image/replicas/resources/security/probes/labels) with `Ready`/`Degraded`
status conditions and Events, least-privilege RBAC, and a hardened
Deployment manifest. The reconcile core is pure Python; kopf handlers are
import-guarded so the file compiles and demos without kopf.

Honesty: **code-complete template, not running in a live cluster**, no
published image. See `operator/README.md` for how to run it with kopf
against a cluster you own.

## 7. Evaluation methodology

- **Determinism:** `run_incident(scenario, seed)` is reproducible; tests
  assert identical output for identical seeds, so regressions are visible.
- **Guardrail tests:** unsafe actions must be blocked at every autonomy
  level; `observe` must execute nothing; low confidence must gate.
- **Retrieval tests:** known queries must rank the expected runbook first
  (`RB-001` for connection pools, `RB-005` for cert expiry) with citations.
- **ML tests:** injected spikes flagged, flat series clean, forecast
  shape/seasonality/trend behaviour pinned.
- **Protocol tests:** MCP `tools/list`/`tools/call`/error paths exercised
  through `handle_request` without a subprocess.
- What is *not* evaluated: real-world diagnostic accuracy. Scenario data
  is authored, so confidence numbers demonstrate the mechanism, not
  measured performance on production incidents. A production version
  would need labelled incident history, precision/recall on root-cause
  ranking, and shadow-mode comparison against human responders.

## 8. Bring-your-own-key LLM option + privacy

The agent interfaces are deliberately LLM-shaped (plan → tool calls →
hypotheses → critique → communicate) so a real model can replace the
deterministic reasoning later:

- **BYO key:** you supply your own provider key (e.g. Azure OpenAI /
  OpenAI / Anthropic); it stays in your browser/session or your backend
  environment — this project ships no key and makes no call by default.
- **Privacy:** with no key, nothing leaves the machine: the UI is static
  (GitHub Pages), the Python layer is local, there is no tracking. With a
  key, only the prompts you trigger go to *your* provider under *your*
  account and their data policy; simulated data means no real telemetry,
  secrets or customer data are in those prompts.
- **Guardrails stay:** an LLM Remediator/Critic would still pass through
  the same `evaluate_action` gates — model output is treated as an
  untrusted proposal, never as an instruction to execute.

## 9. Honesty / limitations

- Simulated scenarios and sample topology — **not live telemetry**, not
  connected to any cloud account; Terraform/Bicep/Helm/operator files are
  deployable templates, **not provisioned** infrastructure.
- TF-IDF ≠ semantic search; z-score/EWMA/Holt-Winters are classical
  statistics, not trained models; "isolation-style" and "Drain-style"
  are faithful miniatures of those algorithms, not the full systems.
- The MCP server follows the protocol *shape*; it is not SDK-based and
  has not been certified against a reference client.
- Confidence/MTTR figures in traces are scenario parameters with seeded
  jitter — illustrative, not measured.
- Cost figures elsewhere in the repo are labelled estimates from
  documented unit-price constants, not live cloud quotes.
