// Exposes the W3C trace context of the request being handled (issue #29).
//
// Every response carries:
// - `traceresponse`: W3C Trace Context Level 2, `00-<trace-id>-<span-id>-<flags>`
// - `X-Trace-Id`: the trace id alone, for humans quoting it in bug reports
//
// The trace id comes from the active span, which the http instrumentation creates
// from Traefik's incoming `traceparent` (or starts as a new root trace for the
// provider webhooks). When tracing is disabled there is no active span and the
// headers are omitted rather than invented.
const { getActiveSpanContext } = require('../../observability/Telemetry');

function traceResponse(req, res, next) {
  const spanContext = getActiveSpanContext();
  if (spanContext) {
    const flags = spanContext.traceFlags.toString(16).padStart(2, '0');
    res.setHeader('traceresponse', `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`);
    res.setHeader('X-Trace-Id', spanContext.traceId);
  }
  next();
}

module.exports = { traceResponse };
