"use strict";
/**
 * Remediation policy engine — pure functions, unit-tested.
 *
 * The controller never acts blindly. Every automated action passes
 * policy evaluation, mirroring how Google/Meta SRE automation is
 * gated in production:
 *
 *  1. Blast radius: at most MAX_CONCURRENT_REMEDIATIONS services may
 *     be auto-remediated at once, and never more than
 *     MAX_BLAST_RADIUS_PCT of the fleet. Beyond that, a human is
 *     paged instead of automation making a bad day worse.
 *  2. Freeze windows: during declared freezes (deploys, peak events)
 *     non-critical automation is deferred. A fully-down service is
 *     still restarted — availability beats freeze discipline — but
 *     config/chaos resets wait.
 *  3. Error budget: when the remaining budget is nearly exhausted,
 *     the safest action escalates from "reset fault" to
 *     "rollback" (in k8s: Argo Rollouts abort/undo; locally: chaos
 *     reset + restart) because every extra error minute is expensive.
 *     When budget is healthy and burn is low, prefer the least
 *     invasive action.
 *  4. Flap damping: a service remediated >= MAX_ACTIONS_PER_HOUR
 *     times in an hour is handed to a human (automation loop guard).
 */

const DEFAULTS = {
  maxConcurrent: 1,
  maxBlastRadiusPct: 34,       // of watched fleet, rounded up, min 1
  budgetCriticalPct: 10,       // below this: escalate to rollback
  maxActionsPerHour: 5,
  freezeWindows: [],           // [{start:"22:00",end:"06:00"}] local time, may wrap midnight
};

function inFreezeWindow(now, windows) {
  const mins = now.getHours() * 60 + now.getMinutes();
  return (windows || []).some(({ start, end }) => {
    const [sh, sm] = start.split(":").map(Number);
    const [eh, em] = end.split(":").map(Number);
    const s = sh * 60 + sm, e = eh * 60 + em;
    return s <= e ? mins >= s && mins < e : mins >= s || mins < e;
  });
}

function parseFreezeWindows(envValue) {
  if (!envValue) return [];
  return envValue.split(",").map((w) => {
    const [start, end] = w.trim().split("-");
    return { start, end };
  }).filter((w) => w.start && w.end);
}

/**
 * @param {object} ctx
 * @param {boolean} ctx.up                 service process reachable
 * @param {object}  ctx.chaos              {errorRate, latencyMs, active}
 * @param {number|null} ctx.budgetRemainingPct  from SLO engine (null=unknown)
 * @param {number}  ctx.activeRemediations remediations currently running
 * @param {number}  ctx.fleetSize          watched services
 * @param {number}  ctx.actionsLastHour    remediations for this service in last hour
 * @param {Date}    ctx.now
 * @param {object}  [ctx.config]           overrides of DEFAULTS
 * @returns {{action:string, reason:string}}
 *   action: none | defer_freeze | page_human | reset_fault |
 *           restart | rollback
 */
function evaluatePolicy(ctx) {
  const cfg = { ...DEFAULTS, ...(ctx.config || {}) };
  const harmful = ctx.up && ctx.chaos &&
    (ctx.chaos.errorRate >= 0.2 || ctx.chaos.latencyMs >= 1000);
  if (ctx.up && !harmful) return { action: "none", reason: "healthy" };

  // Flap damping first: a looping automation is worse than the fault.
  if (ctx.actionsLastHour >= cfg.maxActionsPerHour) {
    return { action: "page_human",
      reason: `flap damping: ${ctx.actionsLastHour} actions in last hour >= ${cfg.maxActionsPerHour}` };
  }

  // Blast radius.
  const blastCap = Math.max(1, Math.ceil((cfg.maxBlastRadiusPct / 100) * ctx.fleetSize));
  const cap = Math.min(cfg.maxConcurrent, blastCap);
  if (ctx.activeRemediations >= cap) {
    return { action: "page_human",
      reason: `blast radius: ${ctx.activeRemediations} active remediations >= cap ${cap}` };
  }

  const frozen = inFreezeWindow(ctx.now || new Date(), cfg.freezeWindows);

  if (!ctx.up) {
    // Down service: restart even during freeze.
    return { action: "restart",
      reason: frozen ? "service down (freeze overridden for availability)" : "service down" };
  }

  if (frozen) {
    return { action: "defer_freeze", reason: "harmful fault but freeze window active; deferring non-critical action" };
  }

  if (ctx.budgetRemainingPct !== null && ctx.budgetRemainingPct !== undefined &&
      ctx.budgetRemainingPct < cfg.budgetCriticalPct) {
    return { action: "rollback",
      reason: `error budget critical (${ctx.budgetRemainingPct.toFixed(1)}% left < ${cfg.budgetCriticalPct}%): escalate to rollback` };
  }

  return { action: "reset_fault",
    reason: `harmful fault (errorRate=${ctx.chaos.errorRate}, latency=${ctx.chaos.latencyMs}ms), budget healthy: least-invasive reset` };
}

module.exports = { evaluatePolicy, inFreezeWindow, parseFreezeWindows, DEFAULTS };
