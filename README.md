# SRE Command Center

An interactive DevOps/SRE toolkit that runs entirely in the browser — no backend,
no build step, no tracking. Built by **Subhasis Nanda**, Multi-Cloud DevOps
Engineer (Azure + AWS) / SRE, AZ-400 certified, Bengaluru.

**Live demo:** https://subhasis0007.github.io/sre-command-center/

> Screenshot: add `docs/screenshot.png` after first deploy and reference it here.

## Why

SLO maths, Kubernetes rightsizing and pipeline design usually live in scattered
spreadsheets and wiki pages. This project puts the four tools I reach for most
into one fast static page, with the calculation logic kept in pure, unit-tested
functions instead of being buried in DOM code.

## Features

1. **SLO & Error Budget Calculator** — target SLO, window and observed downtime
   → allowed downtime, budget consumed/remaining, achieved SLO, burn rate,
   MTTR, and multi-window burn-rate alert thresholds (fast/slow burn, page vs
   ticket) following the Google SRE Workbook strategy.
2. **Kubernetes Rightsizing Calculator** — replicas, requests/limits, node size
   and count, observed utilisation → requested vs allocatable capacity (10%
   node reserve), headroom, recommended requests/limits, recommended node
   count at 70% packing, monthly cost impact, and over/under-provisioning
   warnings.
3. **CI/CD Pipeline Visualizer** — toggle stages (lint, test, SAST, build,
   image scan, push, staging, smoke, approval, canary, production) and get a
   live diagram, duration estimate, and generated **GitHub Actions** and
   **Azure DevOps** YAML for the same pipeline, with copy buttons.
4. **Incident Runbook Generator** — severity, service and symptoms → a
   structured runbook (detect, triage, mitigate, communicate, postmortem
   checklist) you can copy or download as Markdown.
5. **Platform architecture** — the Azure pattern behind my projects: GitHub
   Actions / Azure DevOps → ACR → Argo CD GitOps → AKS behind APIM, with Key
   Vault, Prometheus/Grafana and Log Analytics.

## Tech

- Vanilla HTML, CSS and JavaScript — zero dependencies, zero CDN calls,
  works offline and from `file://`.
- `calculators.js` holds pure functions shared by the UI and the tests.
- `app.js` is DOM wiring only. `styles.css` is a responsive, accessible dark
  dashboard theme (labels, focus states, reduced-motion support).
- Tests use the built-in Node.js test runner — no packages to install.

## Run locally

```bash
git clone https://github.com/Subhasis0007/sre-command-center.git
cd sre-command-center

# Option A: just open index.html in a browser
# Option B: serve it
python3 -m http.server 8000
# then visit http://localhost:8000

# Run the unit tests (Node.js 18+)
node --test
```

## CI/CD

`.github/workflows/deploy.yml` runs on every push to `main`:

1. **Test job** — checks out the repo and runs `node --test`.
2. **Deploy job** — only if tests pass: `actions/configure-pages`,
   `actions/upload-pages-artifact` and `actions/deploy-pages` publish the
   static site to GitHub Pages.

To enable it on a fresh repo: **Settings → Pages → Build and deployment →
Source: GitHub Actions**.

## Project structure

```
sre-command-center/
├── index.html          # page structure + architecture SVG
├── styles.css          # dark dashboard theme
├── calculators.js      # pure logic: SLO, rightsizing, pipeline, runbook
├── app.js              # UI wiring
├── tests/
│   └── calculators.test.mjs
└── .github/workflows/
    └── deploy.yml      # test + GitHub Pages deploy
```

## Author

- GitHub: https://github.com/Subhasis0007
- LinkedIn: https://www.linkedin.com/in/subhasis-n-278524190

## License

MIT — see [LICENSE](LICENSE).
