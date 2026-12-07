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
const http = require('node:http');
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
const { HttpBookingNotifier } = require('../../../src/adapters/notifiers/HttpBookingNotifier');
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
let bookingStub;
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

// Local Booking stub: records every notification request (headers included).
function startBookingStub(responses) {
  const received = [];
  const queue = [...responses];
  const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers });
      const { status = 200 } = queue.shift() ?? {};
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise((resolve) => {
    stub.listen(0, '127.0.0.1', () => {
      resolve({
        server: stub,
        baseUrl: `http://127.0.0.1:${stub.address().port}`,
        received,
        close: () => stub.close(),
      });
    });
  });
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
  bookingStub = await startBookingStub([{ status: 200 }]);

  paymentRepository = new InMemoryPaymentRepository();
  const app = buildApp({
    paymentRepository,
    paymentProvider: new FakePaymentProvider(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    processedEventStore: new InMemoryProcessedEventStore(),
    webhookAdapter: new StripeWebhookAdapter({ webhookSecret: WEBHOOK_SECRET }),
    bookingNotifier: new HttpBookingNotifier({
      notifyUrl: bookingStub.baseUrl,
      serviceToken: null,
      timeoutMs: 2000,
    }),
    jwtConfig: { secret: JWT_SECRET },
  });
  server = app.listen(0);
  baseUrl = `http://localhost:${server.address().port}`;
});

afterEach(() => {
  server.close();
  bookingStub.close();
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

test('the Booking notification carries the request traceparent, and retries are separate child spans', async () => {
  // First notify attempt fails (503), the retry succeeds: two requests, one trace.
  bookingStub.close();
  bookingStub = await startBookingStub([{ status: 503 }, { status: 200 }]);
  server.close();
  const paymentRepository = new InMemoryPaymentRepository();
  const app = buildApp({
    paymentRepository,
    paymentProvider: new FakePaymentProvider(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    processedEventStore: new InMemoryProcessedEventStore(),
    webhookAdapter: new StripeWebhookAdapter({ webhookSecret: WEBHOOK_SECRET }),
    bookingNotifier: new HttpBookingNotifier({
      notifyUrl: bookingStub.baseUrl,
      serviceToken: null,
      timeoutMs: 2000,
    }),
    jwtConfig: { secret: JWT_SECRET },
  });
  server = app.listen(0);
  baseUrl = `http://localhost:${server.address().port}`;

  const response = await request('/payments', {
    method: 'POST',
    body: { ...PAYMENT_BODY, paymentMethodToken: 'tok_decline' },
    key: 'trace-notify',
  });

  assert.strictEqual(response.status, 422);
  assert.strictEqual((await response.json()).status, 'FAILED');

  // Both attempts carried the traceparent of the request that caused them.
  assert.equal(bookingStub.received.length, 2);
  for (const req of bookingStub.received) {
    assert.match(req.headers.traceparent, new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`));
  }

  // Each attempt is its own client span, both children of the payment.create span.
  // (The test's own fetch to the app is a third CLIENT span in the same trace,
  // so the notify spans are picked out by their URL.)
  await waitForSpan('payment.create');
  const isNotifySpan = (s) =>
    s.kind === api.SpanKind.CLIENT &&
    s.spanContext().traceId === TRACE_ID &&
    String(s.attributes['url.full'] ?? '').includes('/internal/payments/result');
  await waitUntil(() => spans().filter(isNotifySpan).length >= 2);
  const domainSpan = spanNamed('payment.create');
  const notifySpans = spans().filter(isNotifySpan);
  assert.equal(notifySpans.length, 2);
  assert.ok(new Set(notifySpans.map((s) => s.spanContext().spanId)).size === 2);
  for (const span of notifySpans) {
    assert.equal(span.parentSpanContext?.spanId, domainSpan.spanContext().spanId);
  }
});

test('a webhook starts a root trace and its fire-and-forget notify keeps that trace', async () => {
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

  // The notify is fire-and-forget: it happens after the webhook response, but it
  // still carries the webhook trace. Poll briefly for it to arrive.
  const deadline = Date.now() + 2000;
  while (bookingStub.received.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(bookingStub.received.length, 1);
  assert.match(
    bookingStub.received[0].headers.traceparent,
    new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`),
  );
});
