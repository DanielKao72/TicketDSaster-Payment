// W3C trace context, end to end (issue #29).
//
// The telemetry SDK is started FIRST, before express/pg/undici are required,
// with an in-memory exporter: no collector is involved and nothing is exported
// over the network. That mirrors the production `--require` load order.
const { InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace');
const api = require('@opentelemetry/api');
const {
  initTelemetry,
  shutdownTelemetry,
} = require('../../../src/infrastructure/observability/Telemetry');

const exporter = new InMemorySpanExporter();
initTelemetry({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

const { test, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { buildApp } = require('../../../src/infrastructure/express/App');
const {
  InMemoryPaymentRepository,
} = require('../../../src/adapters/repositories/InMemoryPaymentRepository');
const {
  InMemoryIdempotencyStore,
} = require('../../../src/adapters/repositories/InMemoryIdempotencyStore');
const {
  InMemoryProcessedEventStore,
} = require('../../../src/adapters/repositories/InMemoryProcessedEventStore');
const { FakePaymentProvider } = require('../../../src/adapters/providers/FakePaymentProvider');
const { StripeWebhookAdapter } = require('../../../src/adapters/providers/StripeWebhookAdapter');
const { CreatePaymentUseCase } = require('../../../src/core/use-cases/CreatePaymentUseCase');
const { PAYMENT_REQUEST } = require('../../core/use-cases/Fixtures');

const JWT_SECRET = 'test-secret';
const FAN_ID = '00000000-0000-4000-8000-000000000001';
const SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
const WEBHOOK_SECRET = 'whsec_test_secret';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN_ID = '00f067aa0ba902b7';

const PAYMENT_BODY = {
  sessionId: SESSION_ID,
  amount: 150000,
  currency: 'MXN',
  paymentMethodToken: 'tok_visa',
};

let server;
let baseUrl;
let paymentRepository;

function tokenFor(sub = FAN_ID, role = 'Fan') {
  return jwt.sign({ sub, role }, JWT_SECRET, { expiresIn: '5m' });
}

// Runs a request as if it came from Traefik or Booking: inside a context that
// carries the trace id we want the service to continue. The instrumented client
// (undici) injects that traceparent itself, so the server receives exactly one
// header. Setting traceparent by hand as well would send two values and the
// server could not extract either.
function withUpstreamTrace(fn) {
  const upstream = api.trace.wrapSpanContext({
    traceId: TRACE_ID,
    spanId: PARENT_SPAN_ID,
    traceFlags: api.TraceFlags.SAMPLED,
    isRemote: true,
  });
  return api.context.with(api.trace.setSpan(api.context.active(), upstream), fn);
}

function request(path, { method = 'GET', body, key } = {}) {
  return withUpstreamTrace(() =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenFor()}`,
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

function signWebhook(body, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestamp}.`)
    .update(body)
    .digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

function spans() {
  return exporter.getFinishedSpans();
}

function serverSpanFor(method, route) {
  return spans().find(
    (s) =>
      s.kind === api.SpanKind.SERVER &&
      s.attributes['http.request.method'] === method &&
      s.attributes['http.route'] === route,
  );
}

function spanNamed(name) {
  return spans().find((s) => s.name === name);
}

// Span export is async (SimpleSpanProcessor awaits the span resource): wait
// until the span we need has landed in the exporter instead of asserting
// synchronously after the request.
async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForSpan(name, timeoutMs = 2000) {
  await waitUntil(() => spanNamed(name), timeoutMs);
  return spanNamed(name);
}

after(async () => {
  await shutdownTelemetry();
});

beforeEach(async () => {
  exporter.reset();
  paymentRepository = new InMemoryPaymentRepository();
  const app = buildApp({
    paymentRepository,
    paymentProvider: new FakePaymentProvider(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    processedEventStore: new InMemoryProcessedEventStore(),
    webhookAdapter: new StripeWebhookAdapter({ webhookSecret: WEBHOOK_SECRET }),
    jwtConfig: { secret: JWT_SECRET },
  });
  server = app.listen(0);
  baseUrl = `http://localhost:${server.address().port}`;
});

afterEach(() => {
  server.close();
});

test('an incoming traceparent is continued: response carries it back and spans share the trace id', async () => {
  const response = await request('/payments', {
    method: 'POST',
    body: PAYMENT_BODY,
    key: 'trace-1',
  });

  assert.strictEqual(response.status, 201);
  const payment = await response.json();

  // The trace id comes back on every response, in both header forms.
  assert.strictEqual(response.headers.get('X-Trace-Id'), TRACE_ID);
  const traceresponse = response.headers.get('traceresponse');
  assert.match(traceresponse, new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`));

  // The inbound trace is continued, not restarted: the server span has the same
  // trace id and a remote parent (the upstream client span), and the route
  // template as attribute.
  await waitForSpan('payment.create');
  const serverSpan = serverSpanFor('POST', '/payments');
  assert.ok(serverSpan, 'expected a server span for POST /payments');
  assert.strictEqual(serverSpan.spanContext().traceId, TRACE_ID);
  assert.strictEqual(serverSpan.parentSpanContext?.traceId, TRACE_ID);
  assert.strictEqual(serverSpan.parentSpanContext?.isRemote, true);

  // The domain span is a child of the same trace and names the payment.
  const domainSpan = spanNamed('payment.create');
  assert.ok(domainSpan, 'expected a payment.create span');
  assert.strictEqual(domainSpan.spanContext().traceId, TRACE_ID);
  assert.strictEqual(domainSpan.attributes['payment.id'], payment.id);
  assert.strictEqual(domainSpan.attributes['payment.status'], 'AUTHORIZED');

  // The traceresponse span id belongs to the same trace.
  assert.strictEqual(traceresponse.split('-')[2].length, 16);
});

test('error responses include traceId in the envelope, matching X-Trace-Id', async () => {
  const response = await request('/payments', {
    method: 'POST',
    body: { sessionId: SESSION_ID },
    key: 'trace-err',
  });

  assert.strictEqual(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.traceId, TRACE_ID);
  assert.equal(response.headers.get('X-Trace-Id'), TRACE_ID);

  const unknown = await request('/payments/00000000-0000-4000-8000-000000000099');
  assert.strictEqual(unknown.status, 404);
  assert.equal((await unknown.json()).error.traceId, TRACE_ID);
});

test('GET /health creates no spans', async () => {
  const response = await fetch(`${baseUrl}/health`);

  assert.strictEqual(response.status, 200);
  // Give the (ignored) request a moment to settle, then assert nothing was recorded.
  await new Promise((resolve) => setTimeout(resolve, 25));
  // /health is ignored by the http instrumentation, so there is no span and
  // therefore no trace id to report on the response.
  assert.equal(spans().filter((s) => s.attributes['http.route'] === '/health').length, 0);
  assert.equal(response.headers.get('X-Trace-Id'), null);
});

test('a webhook continues the caller trace in its webhook.handle span', async () => {
  // A PENDING payment in the app's own repository, which the webhook can resolve.
  const createPayment = new CreatePaymentUseCase({
    paymentRepository,
    paymentProvider: {
      authorize: async () => ({ status: 'PENDING', providerReference: 'pi_pending_1' }),
    },
  });
  await createPayment.execute(PAYMENT_REQUEST);

  const body = JSON.stringify({
    id: 'evt_trace_1',
    type: 'payment_intent.payment_failed',
    data: { object: { id: 'pi_pending_1', last_payment_error: { code: 'card_declined' } } },
  });
  const response = await withUpstreamTrace(() =>
    fetch(`${baseUrl}/webhooks/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': signWebhook(body),
      },
      body,
    }),
  );

  assert.strictEqual(response.status, 200);
  assert.strictEqual((await response.json()).outcome, 'applied');
  assert.equal(response.headers.get('X-Trace-Id'), TRACE_ID);

  const webhookSpan = await waitForSpan('webhook.handle');
  assert.ok(webhookSpan, 'expected a webhook.handle span');
  assert.strictEqual(webhookSpan.spanContext().traceId, TRACE_ID);
  assert.strictEqual(webhookSpan.attributes['stripe.event_id'], 'evt_trace_1');
  assert.strictEqual(webhookSpan.attributes['stripe.event_type'], 'payment_intent.payment_failed');
  assert.strictEqual(webhookSpan.attributes['webhook.outcome'], 'applied');
});
