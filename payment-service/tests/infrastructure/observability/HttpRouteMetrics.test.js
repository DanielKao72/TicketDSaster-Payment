// HTTP RED metrics labels (issue #30): requests that match no route are counted
// under http.route="unmatched" (never the raw URL), and the 429 counter is labelled
// with the rate-limited mount path.
//
// The SDK starts FIRST, with an in-memory metric reader, before express is
// required, as `node --require` does in production. Nothing is exported.
const { InMemorySpanExporter } = require('@opentelemetry/sdk-trace');
const {
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
  AggregationTemporality,
} = require('@opentelemetry/sdk-metrics');
const {
  initTelemetry,
  shutdownTelemetry,
} = require('../../../src/infrastructure/observability/Telemetry');

const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const metricReader = new PeriodicExportingMetricReader({
  exporter: metricExporter,
  exportIntervalMillis: 60000,
});
initTelemetry({ spanExporter: new InMemorySpanExporter(), metricReader });

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { buildApp } = require('../../../src/infrastructure/express/App');

after(() => shutdownTelemetry());

function dataPoints(name) {
  return metricExporter
    .getMetrics()
    .flatMap((resourceMetrics) => resourceMetrics.scopeMetrics)
    .flatMap((scopeMetrics) => scopeMetrics.metrics)
    .filter((metric) => metric.descriptor.name === name)
    .flatMap((metric) => metric.dataPoints);
}

async function withServer(app, fn) {
  const server = app.listen(0);
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('a request that matches no route answers 404 JSON and is counted as http.route="unmatched"', async () => {
  await withServer(buildApp(), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/payments-typo/123?x=1`);
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'NOT_FOUND');
  });
  await metricReader.forceFlush();

  const points = dataPoints('http.server.request.duration').filter(
    (point) => point.attributes['http.response.status_code'] === 404,
  );
  assert.equal(points.length, 1);
  assert.equal(points[0].attributes['http.route'], 'unmatched');
  const labels = JSON.stringify(dataPoints('http.server.request.duration'));
  assert.ok(!labels.includes('payments-typo'), 'the raw URL became a label');
});

test('a 429 is counted with the rate-limited mount path as its route', async () => {
  const app = buildApp({ rateLimitOptions: { windowMs: 60000, max: 1 } });
  await withServer(app, async (baseUrl) => {
    await fetch(`${baseUrl}/init`, { method: 'POST' });
    const limited = await fetch(`${baseUrl}/init`, { method: 'POST' });
    assert.equal(limited.status, 429);
  });
  await metricReader.forceFlush();

  const points = dataPoints('payment_rate_limit_exceeded_total');
  assert.equal(points.length, 1);
  assert.deepEqual(points[0].attributes, { route: '/init' });
  assert.equal(points[0].value, 1);
});
