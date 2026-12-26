# Contributing

## Run it
```bash
docker compose up --build        # full stack + Prometheus/Grafana/Redis
node services/test/e2e-local.mjs # no-Docker end-to-end proof
node --test tests/*.test.mjs services/test/*.test.mjs
helm lint deploy/helm/aegisops-live
```

## Rules
- Every behavior change needs a test; e2e loop must stay green.
- No new runtime dependencies without justification (zero-dep services
  are a deliberate supply-chain choice).
- Honest labels: simulated/template vs real/tested, always.
- Chaos/admin endpoints stay authenticated; never log secrets.
- Conventional commits; DCO sign-off appreciated.
