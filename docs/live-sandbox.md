# Aegis live sandbox — actual services, no paid resources

The public browser-only [Aegis dashboard](https://subhasis0007.github.io/sre-command-center/) remains the simulation. This optional hosted sandbox runs the real Node gateway, three microservices and remediation controller in a single free web process group. It is not an AKS/EKS deployment, a multi-node cluster, or a live payment system. Payment requests are synthetic fixture records only.

## Local run

Node 22+; no third-party dependencies, no Docker, no external services.

```sh
export DEMO_ACCESS_TOKEN="$(node -p 'require("node:crypto").randomBytes(32).toString("base64url")')"
DEMO_BIND_HOST=127.0.0.1 PORT=10000 node services/demo/supervisor.mjs
```

Open http://localhost:10000. Use your private environment value as the demo token (no real account/password). Do not commit it. Run `node --test services/demo/sandbox.test.mjs` for the verified local HTTP checks.

The single public facade serves only the dashboard, health, sanitized read-only status and one authenticated, fixed payment-error drill. The actual service ports bind loopback. Children are launched with a fresh random internal admin token, no inherited cloud authentication, no Redis URL, no Docker socket, and kill disabled. Public callers cannot issue arbitrary payment/chaos/admin operations. The bounded drill injects a fault that expires after 20 seconds, generates at most 16 baseline and 20 fault requests, requires a fresh payments incident, a successful controller reset before the automatic fault expiry, and two verified healthy probes. It then verifies independent synthetic business recovery. A failed test is explicitly failed; it does not secretly reset the service and claim success.

One overlapping run is rejected; runs are capped to four/hour and twenty per process lifetime, with at least 60 seconds cooldown. The token is not stored by the browser or sent to any third party. Public status polling is sanitized and cached; no auto-keepalive.

## Deploy free on Render

No account is created by this repository. If you choose Render, use an existing account or create one yourself. Use the Free plan, in a Hobby workspace **with no payment method**. A build-minute spending limit alone does not protect against bandwidth overage. Don't add a database, paid compute, custom domain or other service. The official [Free service limitations](https://render.com/docs/free) explain that a payment method can cause usage-overage billing; without one excessive usage suspends the service instead. Confirm billing controls before creating the service.

1. Sign in to [Render Dashboard](https://dashboard.render.com/). Select **New → Blueprint**, authorize this repository only, select the branch containing `render.yaml`, and review the single Free web service.
2. As an alternative choose **New → Web Service**, select this deployment branch, runtime Node, region Singapore, instance Free; build `node --check services/demo/supervisor.mjs`, start `node --max-old-space-size=64 services/demo/supervisor.mjs`, health path `/healthz`, auto deploy Off.
3. Blueprint generates `DEMO_ACCESS_TOKEN` privately. In manual setup add a random secret of at least 24 characters in the dashboard's environment variables. Never put it in Git or a public link. Set Node version 22.
4. Deploy, wait for the provider-generated HTTPS URL, verify `/healthz` and use the dashboard with that private token. The URL is not known until the provider confirms deployment.

See [Render web services](https://render.com/docs/web-services), [Blueprint reference](https://render.com/docs/blueprint-spec) and [Node version](https://render.com/docs/node-version). A Free web service is a single 512MB instance, may sleep after 15 idle minutes and can lose local state on restart or redeploy. It shares 750 monthly free instance hours with other workspace services. Performance and uptime are not guaranteed. Do not store real credentials, customer data or real transactions. Redis, real Kubernetes, Prometheus, Alertmanager and production-scale traffic remain local/CI workflows, not hosted in this Free profile. The live SLO evidence here is the existing gateway's real metrics sampling, not external Prometheus.

A free provider account and a verified deployed URL are separate from the code/test results. No cloud or hosting success should be claimed until the provider returns a live URL and the authenticated drill passes there.
