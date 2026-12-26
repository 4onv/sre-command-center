"use strict";
/** OpenTelemetry-style trace context (W3C Trace Context), zero deps.
 * Parses/propagates `traceparent: 00-<traceId>-<spanId>-<flags>`
 * through gateway -> services -> controller, emits structured span
 * logs with trace_id/span_id correlation fields. Swap the log sink
 * for an OTLP exporter later; context propagation stays identical. */
const crypto = require("node:crypto");
const { log } = require("./hardening");

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = "0".repeat(32);
const ZERO_SPAN = "0".repeat(16);

function randomHex(bytes) { return crypto.randomBytes(bytes).toString("hex"); }
function newTraceId() { let id; do { id = randomHex(16); } while (id === ZERO_TRACE); return id; }
function newSpanId() { let id; do { id = randomHex(8); } while (id === ZERO_SPAN); return id; }

/** Parse an incoming traceparent header; null when absent/invalid
 * (invalid headers start a fresh trace, never propagate garbage). */
function parseTraceparent(header) {
  if (typeof header !== "string") return null;
  const m = header.trim().toLowerCase().match(TRACEPARENT_RE);
  if (!m || m[1] === ZERO_TRACE || m[2] === ZERO_SPAN) return null;
  return { traceId: m[1], parentSpanId: m[2], sampled: (parseInt(m[3], 16) & 1) === 1 };
}
function formatTraceparent(ctx) {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.sampled === false ? "00" : "01"}`;
}
/** Server span context for an incoming request. */
function contextFromRequest(req) {
  const parent = parseTraceparent(req.headers && req.headers.traceparent);
  return {
    traceId: parent ? parent.traceId : newTraceId(),
    spanId: newSpanId(),
    parentSpanId: parent ? parent.parentSpanId : null,
    sampled: parent ? parent.sampled : true,
  };
}
/** Child context for an outbound call: same trace, new span id,
 * current span becomes the parent. */
function childContext(ctx) {
  return { traceId: ctx.traceId, spanId: newSpanId(),
           parentSpanId: ctx.spanId, sampled: ctx.sampled };
}
function traceHeaders(ctx) {
  return { traceparent: formatTraceparent(ctx), "x-trace-id": ctx.traceId };
}
/** Start a span; end(status, fields) emits one structured span log
 * line (OTel semantic-ish fields) and returns the entry. */
function startSpan(service, name, ctx, fields = {}) {
  const t0 = Date.now();
  return {
    context: ctx,
    end(status = "ok", extra = {}) {
      return log(status === "error" ? "error" : "info", service, "span", {
        span_name: name, trace_id: ctx.traceId, span_id: ctx.spanId,
        parent_span_id: ctx.parentSpanId, status,
        durationMs: Date.now() - t0, ...fields, ...extra,
      });
    },
  };
}
module.exports = { parseTraceparent, formatTraceparent, contextFromRequest,
  childContext, traceHeaders, startSpan, newTraceId, newSpanId };
