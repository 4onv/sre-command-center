"use strict";
/** OpenTelemetry-style trace context (W3C Trace Context), zero deps.
 * Parses/propagates `traceparent: 00-<traceId>-<spanId>-<flags>`
 * through gateway -> services -> controller, emits structured span
 * logs with trace_id/span_id correlation fields, and exports spans
 * via OTLP/HTTP (JSON) when OTEL_EXPORTER_OTLP_ENDPOINT is set:
 * batched, bounded queue (drop-oldest, counted), never blocks or
 * throws into the request path. */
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
  let ended = false;
  return {
    context: ctx,
    end(status = "ok", extra = {}) {
      const entry = log(status === "error" ? "error" : "info", service, "span", {
        span_name: name, trace_id: ctx.traceId, span_id: ctx.spanId,
        parent_span_id: ctx.parentSpanId, status,
        durationMs: Date.now() - t0, ...fields, ...extra,
      });
      if (!ended) { // double-end must not double-export
        ended = true;
        exporterFor(service).enqueue({
          traceId: ctx.traceId, spanId: ctx.spanId,
          parentSpanId: ctx.parentSpanId, name, status,
          startMs: t0, endMs: Date.now(),
          attributes: { ...fields, ...extra },
        });
      }
      return entry;
    },
  };
}

// ---------- OTLP/HTTP exporter (JSON, batched) ----------
function otlpAttributes(obj = {}) {
  return Object.entries(obj)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([key, v]) => ({ key, value:
      typeof v === "boolean" ? { boolValue: v }
      : Number.isInteger(v) ? { intValue: String(v) }
      : typeof v === "number" ? { doubleValue: v }
      : { stringValue: String(v) } }));
}
function parseOtlpHeaders(raw = "") {
  const headers = {};
  for (const pair of String(raw).split(",")) {
    const i = pair.indexOf("=");
    if (i > 0) headers[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return headers;
}
/** Batching OTLP exporter. enqueue() is fire-and-forget; flush()
 * POSTs one resourceSpans payload. Failures drop the batch and
 * count it — telemetry must never take down the service. */
class OtlpExporter {
  constructor({ endpoint, serviceName = "aegis", batchSize = 100,
                flushIntervalMs = 5000, maxQueue = 1000,
                timeoutMs = 3000, headers = {}, fetchImpl } = {}) {
    this.endpoint = endpoint ? endpoint.replace(/\/+$/, "") : "";
    this.serviceName = serviceName;
    this.batchSize = batchSize; this.maxQueue = maxQueue;
    this.timeoutMs = timeoutMs; this.headers = headers;
    this.fetchImpl = fetchImpl || ((...a) => fetch(...a));
    this.queue = []; this.dropped = 0; this.exported = 0;
    this.flushing = null;
    if (this.endpoint && flushIntervalMs > 0) {
      this.timer = setInterval(() => this.flush(), flushIntervalMs);
      this.timer.unref?.();
    }
  }
  get enabled() { return Boolean(this.endpoint); }
  enqueue(span) {
    if (!this.enabled) return false;
    if (this.queue.length >= this.maxQueue) {
      this.queue.shift(); this.dropped += 1; // drop oldest, bounded
    }
    this.queue.push(span);
    if (this.queue.length >= this.batchSize) this.flush();
    return true;
  }
  payload(spans) {
    return { resourceSpans: [{
      resource: { attributes: otlpAttributes({
        "service.name": this.serviceName,
        "telemetry.sdk.name": "aegis-otlp", "telemetry.sdk.language": "nodejs",
      }) },
      scopeSpans: [{ scope: { name: "aegis" }, spans: spans.map((s) => ({
        traceId: s.traceId, spanId: s.spanId,
        ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
        name: s.name, kind: 2, // SPAN_KIND_SERVER
        startTimeUnixNano: String(BigInt(s.startMs) * 1000000n),
        endTimeUnixNano: String(BigInt(s.endMs) * 1000000n),
        attributes: otlpAttributes(s.attributes),
        status: { code: s.status === "error" ? 2 : 1 },
      })) }],
    }] };
  }
  async flush() {
    if (this.flushing) return this.flushing; // join in-flight batch
    if (!this.enabled || this.queue.length === 0) return { sent: 0 };
    const spans = this.queue.splice(0, this.queue.length);
    this.flushing = (async () => {
      try {
        const res = await this.fetchImpl(`${this.endpoint}/v1/traces`, {
          method: "POST",
          headers: { "content-type": "application/json", ...this.headers },
          body: JSON.stringify(this.payload(spans)),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`otlp http ${res.status}`);
        this.exported += spans.length;
        return { sent: spans.length };
      } catch (e) {
        this.dropped += spans.length;
        log("error", this.serviceName, "otlp export failed, batch dropped",
          { spans: spans.length, error: String(e.message || e) });
        return { sent: 0, error: String(e.message || e) };
      } finally { this.flushing = null; }
    })();
    return this.flushing;
  }
  async shutdown() {
    if (this.timer) clearInterval(this.timer);
    return this.flush();
  }
  stats() {
    return { enabled: this.enabled, queued: this.queue.length,
             exported: this.exported, dropped: this.dropped };
  }
}
// One exporter per service name, configured from OTEL_* env.
const exporters = new Map();
let exporterOverride = null;
function exporterFor(service) {
  if (exporterOverride) return exporterOverride;
  if (!exporters.has(service)) {
    const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "";
    exporters.set(service, new OtlpExporter({
      endpoint, serviceName: service,
      batchSize: Number(process.env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE || 100),
      flushIntervalMs: Number(process.env.OTEL_BSP_SCHEDULE_DELAY || 5000),
      headers: parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS || ""),
    }));
    if (endpoint) log("info", service, "otlp exporter enabled", { endpoint });
  }
  return exporters.get(service);
}
/** Test hook / explicit wiring. Pass null to restore env config. */
function configureTracing({ exporter } = {}) {
  exporterOverride = exporter || null;
}
async function flushSpans() {
  if (exporterOverride) return exporterOverride.flush();
  await Promise.all([...exporters.values()].map((e) => e.flush()));
}
module.exports = { parseTraceparent, formatTraceparent, contextFromRequest,
  childContext, traceHeaders, startSpan, newTraceId, newSpanId,
  OtlpExporter, otlpAttributes, parseOtlpHeaders, exporterFor,
  configureTracing, flushSpans };
