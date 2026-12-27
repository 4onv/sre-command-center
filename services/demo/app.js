"use strict";
const $ = (id) => document.getElementById(id);
let interval = null;
let lastStatus = null;
let pending = false;
function card(item) {
  const div = document.createElement("div"); div.className = "card";
  const name = document.createElement("strong"); name.textContent = item.name;
  const health = document.createElement("span");
  health.className = item.up && !item.injectedFault ? "good" : "bad";
  health.textContent = item.injectedFault ? "Fault active" : item.up ? "Healthy" : "Unavailable";
  div.append(name, health); return div;
}
const labels = {
  scenario_started: "Scenario started",
  healthy_baseline: "Healthy synthetic payments confirmed",
  bounded_fault_injected: "Bounded payment fault injected",
  failed_synthetic_requests: "Failed payment requests observed",
  real_slo_alert_observed: "Real SLO alert firing",
  controller_incident_resolved: "Controller incident resolved",
  real_business_recovery_verified: "Business recovery independently checked",
  verification_failed: "Evidence check failed",
};
function render(data) {
  lastStatus = data;
  $("services").replaceChildren(...data.services.map(card));
  if (!data.services.length) $("services").textContent = "Services starting or temporarily unavailable.";
  const p = data.slo.find(s => s.service === "payments");
  $("summary").textContent = p ? `Payments: ${p.requests ?? "unknown"} synthetic requests · ${p.errors ?? "unknown"} errors · active SLO alert: ${data.alertActive ? "yes" : "no"}` : "Waiting for live measurements.";
  const run = data.scenario;
  $("result").textContent = run.state === "passed" ? `PASS — verified recovery, incident ${run.evidence.incidentId}, total drill ${(run.evidence.elapsedMs/1000).toFixed(1)}s`
    : run.state === "failed" ? "FAILED — check timeline; no success is claimed"
    : run.state === "running" ? "Running the real incident drill…" : "Waiting for a drill.";
  $("timeline").replaceChildren(...run.events.map(e => {
    const item = document.createElement("li");
    const extra = e.failures !== undefined ? ` (${e.failures}/${e.requests})` :
      e.burnRate !== undefined && e.burnRate !== null ? ` (${e.burnRate.toFixed(1)}×)` :
      e.reason ? ` (${e.reason})` : "";
    item.textContent = `${new Date(e.at).toLocaleTimeString()} · ${labels[e.stage] || e.stage}${extra}`;
    return item;
  }));
  $("run").disabled = pending || !data.ready || run.state === "running" || data.cooldownMs > 0;
  if (run.state === "running" && !document.hidden) startPolling();
  else stopPolling();
  $("notice").textContent = data.cooldownMs && run.state !== "running" ?
    `Cooldown: ${Math.ceil(data.cooldownMs/1000)}s remaining. Refresh when ready.` :
    "Only one bounded run at a time. No real transactions.";
}
async function refresh() {
  try {
    const r = await fetch("/api/status", {cache: "no-store"});
    if (!r.ok) throw Error("status");
    render(await r.json());
  } catch { $("notice").textContent = "Sandbox temporarily unavailable; refresh in a moment."; }
}
function stopPolling() { if (interval) clearInterval(interval); interval=null; }
function startPolling() { if (!interval) interval=setInterval(() => { if (!document.hidden) void refresh(); }, 2000); }
$("refresh").addEventListener("click", refresh);
$("run").addEventListener("click", async () => {
  const token = $("token").value;
  if (!token) { $("notice").textContent = "Enter the deployment demo token."; return; }
  pending = true; $("run").disabled=true; $("token").value="";
  try {
    const r=await fetch("/api/scenario", {method:"POST", headers:{authorization:"Bearer "+token}});
    if (r.ok) { startPolling(); await refresh(); }
    else { const data=await r.json(); $("notice").textContent = `Could not start: ${data.error}. Refresh or check the token.`; }
  } catch { $("notice").textContent = "Could not reach sandbox."; }
  finally { pending=false; if (lastStatus) $("run").disabled=!lastStatus.ready||lastStatus.scenario.state==="running"||lastStatus.cooldownMs>0; }
});
document.addEventListener("visibilitychange", () => { if (document.hidden) stopPolling(); else void refresh(); });
void refresh();
