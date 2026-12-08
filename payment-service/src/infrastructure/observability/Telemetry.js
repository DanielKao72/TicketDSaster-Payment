// OpenTelemetry bootstrap (issue #29).
//
// Loads BEFORE express, pg and undici — via `node --require` (see `npm start`,
// the Dockerfile CMD and docs/operations/runbook.md) — so the instrumentations
// patch those modules before they are first required.
//
// The SDK reads the OTEL_* variables itself. That is the one documented exception
// to the "config only" rule in AGENTS.md: the OTel SDK and exporters are configured
// from the environment by design (endpoint, sampler, resource), and the service
// config only supplies service.version / deployment.environment from package.json
// and APP_ENV. With OTEL_SDK_DISABLED=true, or without OTEL_EXPORTER_OTLP_ENDPOINT,
// the SDK is not started: tests and local dev run with no-op tracing and never try
// to export.
const api = require('@opentelemetry/api');
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto');
const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-proto');
const { PeriodicExportingMetricReader, AggregationType } = require('@opentelemetry/sdk-metrics');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');
const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
const { UndiciInstrumentation } = require('@opentelemetry/instrumentation-undici');
const { RuntimeNodeInstrumentation } = require('@opentelemetry/instrumentation-runtime-node');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } = require('@opentelemetry/semantic-conventions');
const config = require('../config');

let sdk = null;

function telemetryEnabled() {
  if (process.env.OTEL_SDK_DISABLED === 'true') return false;
  return Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
}

// Only the instrumentations the service needs, not auto-instrumentations-node:
// http (inbound requests and Stripe's outbound https), express (http.route),
// undici (global fetch → Booking) and pg (knex). No request/response headers or
// bodies are ever recorded as span attributes, and pg never records query
// parameters, so no JWT, Stripe-Signature, payment token or SQL value can leak
// into a span.
function buildInstrumentations() {
  return [
    new HttpInstrumentation({
      // The orchestrator polls /health constantly; those requests are not traces.
      ignoreIncomingRequestHook: (request) =>
        request.method === 'GET' && request.url.split('?')[0] === '/health',
    }),
    new ExpressInstrumentation(),
    new UndiciInstrumentation(),
    new PgInstrumentation({ enhancedDatabaseReporting: false }),
    new RuntimeNodeInstrumentation(),
  ];
}

const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

// Starts the SDK and returns it, or null when telemetry is disabled. Safe to call
// more than once. Tests pass their own spanExporter / spanProcessors / metricReader
// instead of the OTLP exporters so no export is ever attempted.
function initTelemetry({ spanExporter, spanProcessors, metricReader } = {}) {
  if (sdk) return sdk;
  if (!spanExporter && !spanProcessors && !metricReader && !telemetryEnabled()) return null;

  const resolvedMetricReader =
    metricReader ??
    new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter(),
      exportIntervalMillis: 15000,
    });

  sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: 'payment-service',
      [ATTR_SERVICE_VERSION]: config.appVersion,
      // `deployment.environment` is the attribute name the observability stack
      // (and issue #29) uses; the current semconv name is deployment.environment.name.
      'deployment.environment': config.appEnv,
    }),
    ...(spanProcessors
      ? { spanProcessors }
      : { traceExporter: spanExporter ?? new OTLPTraceExporter() }),
    metricReaders: [resolvedMetricReader],
    views: [
      {
        instrumentName: 'http.server.request.duration',
        aggregation: {
          type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
          options: { boundaries: HTTP_DURATION_BUCKETS },
        },
      },
    ],
    instrumentations: buildInstrumentations(),
  });
  sdk.start();
  return sdk;
}

// Flushes buffered spans. Called by the graceful shutdown in src/index.js.
async function shutdownTelemetry() {
  if (!sdk) return;
  const toShutdown = sdk;
  sdk = null;
  await toShutdown.shutdown();
  api.metrics.disable();
}

function getActiveSpanContext() {
  return api.trace.getSpanContext(api.context.active());
}

function getActiveTraceId() {
  return getActiveSpanContext()?.traceId;
}

// Auto-start when this module is loaded via --require. In tests (no endpoint)
// this is a no-op, and initTelemetry() can still be called later with a test exporter.
initTelemetry();

module.exports = { initTelemetry, shutdownTelemetry, getActiveSpanContext, getActiveTraceId };
