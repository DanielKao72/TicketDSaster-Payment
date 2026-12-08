// Telemetry bootstrap: disabled paths and the in-memory test path.
//
// NOTE: this file must not set OTEL_EXPORTER_OTLP_ENDPOINT: with an endpoint set,
// initTelemetry() would build a real OTLP exporter. The tests that need spans
// pass an in-memory exporter explicitly instead.
const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.OTEL_SDK_DISABLED = 'true';

const { InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace');
const {
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
  AggregationTemporality,
} = require('@opentelemetry/sdk-metrics');
const api = require('@opentelemetry/api');
const {
  initTelemetry,
  shutdownTelemetry,
  getActiveTraceId,
} = require('../../../src/infrastructure/observability/Telemetry');

test('initTelemetry() returns null when OTEL_SDK_DISABLED=true', () => {
  assert.equal(initTelemetry(), null);
});

test('initTelemetry() returns null without OTEL_EXPORTER_OTLP_ENDPOINT', () => {
  delete process.env.OTEL_SDK_DISABLED;

  assert.equal(initTelemetry(), null);
});

test('initTelemetry() with an in-memory exporter records spans and shuts down cleanly', async () => {
  const exporter = new InMemorySpanExporter();
  const sdk = initTelemetry({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

  assert.ok(sdk);

  // Span export is async: wait until the span has landed in the exporter.
  async function waitForSpan(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (exporter.getFinishedSpans().length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  const tracer = api.trace.getTracer('telemetry-test');
  await tracer.startActiveSpan('test-span', async (span) => {
    assert.equal(getActiveTraceId(), span.spanContext().traceId);
    span.end();
  });

  // The export happens on a later tick: wait for the span to land.
  await waitForSpan();

  assert.equal(exporter.getFinishedSpans().length, 1);
  assert.equal(exporter.getFinishedSpans()[0].name, 'test-span');
  assert.equal(getActiveTraceId(), undefined);

  await shutdownTelemetry();
  // shutdown() resolves and stops the exporter (InMemorySpanExporter also drops
  // its stored spans on shutdown, so there is nothing left to count here).
  assert.equal(exporter.getFinishedSpans().length, 0);
});

test('initTelemetry() with an in-memory metricReader exports metrics and shuts down cleanly', async () => {
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const metricReader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 60000,
  });

  const sdk = initTelemetry({
    spanExporter: new InMemorySpanExporter(),
    metricReader,
  });
  assert.ok(sdk);

  const meter = api.metrics.getMeter('telemetry-metric-test');
  const counter = meter.createCounter('test_requests_total');
  counter.add(1, { route: '/payments' });

  await metricReader.forceFlush();

  const metrics = metricExporter.getMetrics();
  assert.ok(metrics.length > 0);
  const scopeMetrics = metrics[0].scopeMetrics.find(
    (s) => s.scope.name === 'telemetry-metric-test',
  );
  assert.ok(scopeMetrics);
  assert.equal(scopeMetrics.metrics[0].descriptor.name, 'test_requests_total');

  await shutdownTelemetry();
});
