// Select a fresh, controller-remediated incident for this specific drill.
// A policy decision alone, natural expiry, or an old incident is not proof.
export function findVerifiedReset(incidents, priorIds, faultStarted, durationMs) {
  if (!Array.isArray(incidents)) return undefined;
  return incidents.find(incident => {
    const opened = Date.parse(incident.openedTs);
    const resolved = Date.parse(incident.resolvedTs);
    if (incident.service !== "payments" || incident.reason !== "harmful_fault" ||
        incident.state !== "resolved" || priorIds.has(incident.id) ||
        !Number.isFinite(opened) || opened < faultStarted ||
        !Number.isFinite(resolved) || resolved < opened) return false;
    const timeline = Array.isArray(incident.timeline) ? incident.timeline : [];
    const reset = timeline.find(t => t.msg === "fault reset sent (config rollback)" &&
      Date.parse(t.ts) >= opened && Date.parse(t.ts) < faultStarted + durationMs);
    if (!reset) return false;
    return timeline.some(t => typeof t.msg === "string" &&
      t.msg.startsWith("verification passed (two consecutive healthy probes, chaos cleared)") &&
      Date.parse(t.ts) >= Date.parse(reset.ts) && Date.parse(t.ts) <= resolved + 1000);
  });
}
