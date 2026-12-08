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
