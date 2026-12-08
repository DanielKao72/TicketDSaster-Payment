const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PaymentMetrics } = require('../../../src/ports/outbound/PaymentMetrics');
const { NoopPaymentMetrics } = require('../../../src/adapters/metrics/NoopPaymentMetrics');
const {
  OtelPaymentMetrics,
  normalizeDeclineReason,
} = require('../../../src/adapters/metrics/OtelPaymentMetrics');
const { CreatePaymentUseCase } = require('../../../src/core/use-cases/CreatePaymentUseCase');
const { CapturePaymentUseCase } = require('../../../src/core/use-cases/CapturePaymentUseCase');
const { RefundPaymentUseCase } = require('../../../src/core/use-cases/RefundPaymentUseCase');
const {
  HandleProviderWebhookUseCase,
} = require('../../../src/core/use-cases/HandleProviderWebhookUseCase');
const {
  InMemoryPaymentRepository,
} = require('../../../src/adapters/repositories/InMemoryPaymentRepository');
const {
  InMemoryProcessedEventStore,
} = require('../../../src/adapters/repositories/InMemoryProcessedEventStore');
const { FakePaymentProvider } = require('../../../src/adapters/providers/FakePaymentProvider');
const { PaymentStatus } = require('../../../src/core/domain/PaymentStatus');

function createFakeMetrics() {
  const calls = [];
  return {
    calls,
    paymentTransitioned: (arg) => calls.push({ method: 'paymentTransitioned', arg }),
    paymentCreated: (arg) => calls.push({ method: 'paymentCreated', arg }),
    paymentAmountRecorded: (arg) => calls.push({ method: 'paymentAmountRecorded', arg }),
    paymentDeclined: (arg) => calls.push({ method: 'paymentDeclined', arg }),
    paymentSessionConflict: () => calls.push({ method: 'paymentSessionConflict' }),
    webhookProcessed: (arg) => calls.push({ method: 'webhookProcessed', arg }),
  };
}

test('PaymentMetrics port rejects direct instantiation and incomplete adapters', () => {
  assert.throws(() => new PaymentMetrics(), TypeError);
  class IncompleteMetrics extends PaymentMetrics {}
  assert.throws(() => new IncompleteMetrics(), TypeError);
});

test('NoopPaymentMetrics and OtelPaymentMetrics satisfy PaymentMetrics port', () => {
  const noop = new NoopPaymentMetrics();
  assert.ok(noop instanceof PaymentMetrics);

  const otel = new OtelPaymentMetrics();
  assert.ok(otel instanceof PaymentMetrics);
  assert.equal(normalizeDeclineReason('insufficient_funds'), 'insufficient_funds');
  assert.equal(normalizeDeclineReason('some_custom_bank_code'), 'other');
  assert.equal(normalizeDeclineReason(null), 'unknown');
});

test('Use cases emit expected PaymentMetrics calls for create, capture, refund, and webhook', async () => {
  const paymentRepository = new InMemoryPaymentRepository();
  const processedEventStore = new InMemoryProcessedEventStore();
  const paymentProvider = new FakePaymentProvider();
  const paymentMetrics = createFakeMetrics();

  const createPayment = new CreatePaymentUseCase({
    paymentRepository,
    paymentProvider,
    paymentMetrics,
  });
  const capturePayment = new CapturePaymentUseCase({
    paymentRepository,
    paymentProvider,
    paymentMetrics,
  });
  const refundPayment = new RefundPaymentUseCase({
    paymentRepository,
    paymentProvider,
    paymentMetrics,
  });
  const handleWebhook = new HandleProviderWebhookUseCase({
    paymentRepository,
    processedEventStore,
    paymentMetrics,
  });

  const created = await createPayment.execute({
    userId: 'user-1',
    sessionId: 'sess-1',
    amount: 5000,
    currency: 'MXN',
    paymentMethodToken: 'tok_visa',
    idempotencyKey: 'key-1',
  });
  assert.equal(created.status, PaymentStatus.AUTHORIZED);

  await capturePayment.execute({
    userId: 'user-1',
    paymentId: created.id,
    idempotencyKey: 'key-2',
  });
  await refundPayment.execute({ userId: 'user-1', paymentId: created.id, idempotencyKey: 'key-3' });

  const webhookResult = await handleWebhook.execute({
    eventId: 'evt_1',
    type: 'charge.refunded',
    providerReference: created.chargeReference,
    status: PaymentStatus.REFUNDED,
  });
  assert.equal(webhookResult.outcome, 'ignored');
  assert.equal(webhookResult.reason, 'terminal_status');

  assert.ok(paymentMetrics.calls.some((c) => c.method === 'paymentCreated'));
  assert.ok(
    paymentMetrics.calls.some(
      (c) =>
        c.method === 'paymentTransitioned' &&
        c.arg.from === 'AUTHORIZED' &&
        c.arg.to === 'CAPTURED' &&
        c.arg.trigger === 'api',
    ),
  );
  assert.ok(
    paymentMetrics.calls.some(
      (c) => c.method === 'paymentAmountRecorded' && c.arg.status === 'REFUNDED',
    ),
  );
  assert.ok(
    paymentMetrics.calls.some(
      (c) =>
        c.method === 'webhookProcessed' &&
        c.arg.outcome === 'ignored' &&
        c.arg.reason === 'terminal_status',
    ),
  );
});

test('Use cases emit paymentDeclined on FAILED and do not double count on duplicate webhook', async () => {
  const paymentRepository = new InMemoryPaymentRepository();
  const processedEventStore = new InMemoryProcessedEventStore();
  const decliningProvider = {
    authorize: async () => ({
      status: PaymentStatus.FAILED,
      declineReason: 'insufficient_funds',
      providerReference: 'pi_fail_1',
    }),
  };
  const paymentMetrics = createFakeMetrics();

  const createPayment = new CreatePaymentUseCase({
    paymentRepository,
    paymentProvider: decliningProvider,
    paymentMetrics,
  });

  const failed = await createPayment.execute({
    userId: 'user-2',
    sessionId: 'sess-2',
    amount: 1000,
    currency: 'MXN',
    paymentMethodToken: 'tok_declined',
    idempotencyKey: 'key-decline-1',
  });
  assert.equal(failed.status, PaymentStatus.FAILED);
  assert.ok(
    paymentMetrics.calls.some(
      (c) => c.method === 'paymentDeclined' && c.arg.reason === 'insufficient_funds',
    ),
  );

  const handleWebhook = new HandleProviderWebhookUseCase({
    paymentRepository,
    processedEventStore,
    paymentMetrics,
  });

  const first = await handleWebhook.execute({
    eventId: 'evt_dup',
    type: 'payment_intent.payment_failed',
    providerReference: 'pi_fail_1',
    status: PaymentStatus.FAILED,
  });
  const second = await handleWebhook.execute({
    eventId: 'evt_dup',
    type: 'payment_intent.payment_failed',
    providerReference: 'pi_fail_1',
    status: PaymentStatus.FAILED,
  });
  assert.equal(first.outcome, 'ignored');
  assert.equal(second.outcome, 'duplicate');
  assert.equal(paymentMetrics.calls.filter((c) => c.method === 'paymentTransitioned').length, 1);
});

test('Adapters record retry and circuit breaker metrics, voidAuthorization included', async () => {
  const {
    MeterProvider,
    InMemoryMetricExporter,
    PeriodicExportingMetricReader,
    AggregationTemporality,
  } = require('@opentelemetry/sdk-metrics');
  const {
    RetryingPaymentProvider,
  } = require('../../../src/adapters/providers/RetryingPaymentProvider');
  const {
    CircuitBreakerPaymentProvider,
    CircuitOpenError,
  } = require('../../../src/adapters/providers/CircuitBreakerPaymentProvider');
  const { ProviderUnavailableError } = require('../../../src/core/domain/DomainErrors');

  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60000 });
  const meterProvider = new MeterProvider({ readers: [reader] });
  const meter = meterProvider.getMeter('test-adapters');

  let attempts = 0;
  const flakyProvider = {
    authorize: async () => {
      attempts += 1;
      if (attempts === 1) throw new ProviderUnavailableError('temporary');
      return { status: PaymentStatus.AUTHORIZED, providerReference: 'pi_ok' };
    },
    capture: async () => ({ status: PaymentStatus.CAPTURED, providerReference: 'pi_ok' }),
    refund: async () => ({ status: PaymentStatus.REFUNDED, providerReference: 're_ok' }),
    voidAuthorization: async () => ({ status: PaymentStatus.VOID, providerReference: 'pi_ok' }),
    verifyWebhookSignature: () => true,
  };

  const retrying = new RetryingPaymentProvider({
    provider: flakyProvider,
    retries: 1,
    baseDelayMs: 1,
    meter,
  });
  await retrying.authorize({ paymentId: 'p1', amount: 100, currency: 'MXN' });
  // voidAuthorization (POST /init releasing a hold) goes through the same instrumentation.
  assert.deepEqual(await retrying.voidAuthorization({ paymentId: 'p1' }), {
    status: PaymentStatus.VOID,
    providerReference: 'pi_ok',
  });

  const alwaysFail = {
    authorize: async () => {
      throw new ProviderUnavailableError('down');
    },
    capture: async () => {},
    refund: async () => {},
    voidAuthorization: async () => {
      throw new ProviderUnavailableError('down');
    },
    verifyWebhookSignature: () => true,
  };
  const breaker = new CircuitBreakerPaymentProvider({
    provider: alwaysFail,
    failureThreshold: 1,
    resetTimeoutMs: 60000,
    meter,
  });
  await assert.rejects(() => breaker.authorize({}), ProviderUnavailableError);
  await assert.rejects(() => breaker.authorize({}), CircuitOpenError);
  await assert.rejects(() => breaker.voidAuthorization({}), CircuitOpenError);

  await reader.forceFlush();
  const metricNames = exporter
    .getMetrics()
    .flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name)));

  assert.ok(metricNames.includes('payment_provider_request_duration_seconds'));
  assert.ok(metricNames.includes('payment_provider_retries_total'));
  assert.ok(metricNames.includes('payment_provider_circuit_state'));
  assert.ok(metricNames.includes('payment_provider_circuit_rejections_total'));
  const operations = exporter
    .getMetrics()
    .flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics))
    .filter((m) => m.descriptor.name === 'payment_provider_request_duration_seconds')
    .flatMap((m) => m.dataPoints.map((dp) => dp.attributes.operation));
  assert.ok(operations.includes('voidAuthorization'));

  await meterProvider.shutdown();
});

const { AuthorizePaymentUseCase } = require('../../../src/core/use-cases/AuthorizePaymentUseCase');
const { InitPaymentUseCase } = require('../../../src/core/use-cases/InitPaymentUseCase');
const {
  registerPendingPaymentsGauges,
} = require('../../../src/adapters/metrics/PendingPaymentsGauge');
const { CountingProvider } = require('../../core/use-cases/Fixtures');

const BUYER_ID = '00000000-0000-4000-8000-000000000001';
const GOOD_CARD = { number: '4242424242424242', expiry: '12/30', cvv: '123' };
const DECLINE_CARD = { number: '4000000000000002', expiry: '12/30', cvv: '123' };

function initRequest(overrides = {}) {
  return {
    userId: BUYER_ID,
    purchaseId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000009',
    expiresAt: '2026-12-07T20:00:00.000Z',
    eventSeatIds: ['seat-1'],
    amount: 150000,
    currency: 'MXN',
    ...overrides,
  };
}

function transitions(paymentMetrics) {
  return paymentMetrics.calls
    .filter((c) => c.method === 'paymentTransitioned')
    .map((c) => `${c.arg.from}->${c.arg.to}:${c.arg.trigger}`);
}

test('PATCH /authorize counts transitions and declines, and an already authorized token counts nothing', async () => {
  const paymentRepository = new InMemoryPaymentRepository();
  const paymentProvider = new FakePaymentProvider();
  const paymentMetrics = createFakeMetrics();
  const deps = { paymentRepository, paymentProvider, paymentMetrics };
  const initPayment = new InitPaymentUseCase(deps);
  const authorizePayment = new AuthorizePaymentUseCase(deps);

  const { payment } = await initPayment.execute(initRequest());
  const authorize = (cardDetails, idempotencyKey) =>
    authorizePayment.execute({
      userId: BUYER_ID,
      token: payment.token,
      cardDetails,
      idempotencyKey,
    });

  assert.equal((await authorize(DECLINE_CARD, 'a-1')).status, 'DECLINED');
  // A second decline keeps the token FAILED: an attempt, not a transition.
  assert.equal((await authorize(DECLINE_CARD, 'a-2')).status, 'DECLINED');
  assert.equal((await authorize(GOOD_CARD, 'a-3')).status, 'AUTHORIZED');
  assert.equal((await authorize(GOOD_CARD, 'a-4')).status, 'AUTHORIZED');

  assert.deepEqual(transitions(paymentMetrics), [
    'INITIALIZED->FAILED:api',
    'FAILED->AUTHORIZED:api',
  ]);
  assert.equal(paymentMetrics.calls.filter((c) => c.method === 'paymentDeclined').length, 2);
});

test('PATCH /authorize counts the transition to VOID at the attempt limit', async () => {
  const paymentRepository = new InMemoryPaymentRepository();
  const paymentMetrics = createFakeMetrics();
  const deps = { paymentRepository, paymentProvider: new FakePaymentProvider(), paymentMetrics };
  const { payment } = await new InitPaymentUseCase(deps).execute(initRequest());
  const authorizePayment = new AuthorizePaymentUseCase({ ...deps, maxAttempts: 2 });

  for (const key of ['v-1', 'v-2']) {
    await authorizePayment.execute({
      userId: BUYER_ID,
      token: payment.token,
      cardDetails: DECLINE_CARD,
      idempotencyKey: key,
    });
  }

  assert.deepEqual(transitions(paymentMetrics), ['INITIALIZED->FAILED:api', 'FAILED->VOID:api']);
});

test('POST /init counts the VOID transition of the token it replaces', async () => {
  const paymentMetrics = createFakeMetrics();
  const initPayment = new InitPaymentUseCase({
    paymentRepository: new InMemoryPaymentRepository(),
    paymentProvider: new FakePaymentProvider(),
    paymentMetrics,
  });

  await initPayment.execute(initRequest());
  await initPayment.execute(initRequest()); // same seats: same token, nothing counted
  await initPayment.execute(initRequest({ eventSeatIds: ['seat-2'] }));

  assert.deepEqual(transitions(paymentMetrics), ['INITIALIZED->VOID:api']);
});

function createFakeMeter() {
  const gauges = [];
  let callback;
  return {
    createObservableGauge: (name) => {
      const gauge = { name };
      gauges.push(gauge);
      return gauge;
    },
    addBatchObservableCallback: (fn) => {
      callback = fn;
    },
    async collect() {
      const observed = {};
      await callback({
        observe: (gauge, value, attributes) => {
          observed[gauge.name] = { value, attributes };
        },
      });
      return observed;
    },
  };
}

test('payment_pending_* gauges report the PENDING count and the oldest age', async () => {
  const paymentRepository = new InMemoryPaymentRepository();
  const meter = createFakeMeter();
  registerPendingPaymentsGauges({ paymentRepository, meter, now: () => Date.now() + 60_000 });

  let observed = await meter.collect();
  assert.deepEqual(observed.payment_pending_count, { value: 0, attributes: { status: 'PENDING' } });
  assert.equal(observed.payment_pending_age_seconds.value, 0);

  // A 3DS charge stays PENDING until the provider's webhook arrives.
  const createPayment = new CreatePaymentUseCase({
    paymentRepository,
    paymentProvider: new CountingProvider({
      authorize: async () => ({ status: PaymentStatus.PENDING, providerReference: 'pi_3ds' }),
    }),
  });
  const pending = await createPayment.execute({
    userId: BUYER_ID,
    sessionId: 'sess-pending',
    amount: 5000,
    currency: 'MXN',
    paymentMethodToken: 'tok_visa',
    idempotencyKey: 'pending-1',
  });
  assert.equal(pending.status, PaymentStatus.PENDING);

  observed = await meter.collect();
  assert.equal(observed.payment_pending_count.value, 1);
  assert.ok(observed.payment_pending_age_seconds.value >= 59);
});

test('a failing pending query skips the observation and only logs a warning', async () => {
  const meter = createFakeMeter();
  const warnings = [];
  registerPendingPaymentsGauges({
    paymentRepository: {
      pendingSummary: async () => {
        throw new Error('database down');
      },
    },
    logger: { warn: (context, message) => warnings.push(message) },
    meter,
  });

  const observed = await meter.collect();
  assert.deepEqual(observed, {});
  assert.deepEqual(warnings, ['pending gauge failed']);
});
