const { test } = require('node:test');
const assert = require('node:assert');
const {
  HandleProviderWebhookUseCase,
} = require('../../../src/core/use-cases/HandleProviderWebhookUseCase');
const { CreatePaymentUseCase } = require('../../../src/core/use-cases/CreatePaymentUseCase');
const {
  InMemoryPaymentRepository,
} = require('../../../src/adapters/repositories/InMemoryPaymentRepository');
const {
  InMemoryProcessedEventStore,
} = require('../../../src/adapters/repositories/InMemoryProcessedEventStore');
const { PAYMENT_REQUEST } = require('./Fixtures');

async function pendingPayment(providerReference = 'ch_pending_1') {
  const paymentRepository = new InMemoryPaymentRepository();
  const processedEventStore = new InMemoryProcessedEventStore();
  const createPayment = new CreatePaymentUseCase({
    paymentRepository,
    paymentProvider: { authorize: async () => ({ status: 'PENDING', providerReference }) },
  });
  const payment = await createPayment.execute(PAYMENT_REQUEST);

  return {
    payment,
    paymentRepository,
    processedEventStore,
    webhook: new HandleProviderWebhookUseCase({
      paymentRepository,
      processedEventStore,
    }),
    providerReference,
  };
}

function event(providerReference, status, overrides = {}) {
  return {
    eventId: `evt_${status}_${Math.random().toString(36).slice(2)}`,
    type: `test.${status}`,
    providerReference,
    status,
    ...overrides,
  };
}

test('resolves a PENDING payment to AUTHORIZED', async () => {
  const { payment, paymentRepository, webhook, providerReference } = await pendingPayment();

  const result = await webhook.execute(event(providerReference, 'AUTHORIZED'));

  assert.strictEqual(result.outcome, 'applied');
  const stored = await paymentRepository.findById(payment.id);
  assert.strictEqual(stored.status, 'AUTHORIZED');
  assert.strictEqual(stored.transactions.at(-1).type, 'CHARGE');
  assert.strictEqual(stored.transactions.at(-1).status, 'SUCCEEDED');
});

test('resolves a PENDING payment directly to CAPTURED', async () => {
  const { payment, paymentRepository, webhook, providerReference } = await pendingPayment();

  await webhook.execute(event(providerReference, 'CAPTURED'));

  assert.strictEqual((await paymentRepository.findById(payment.id)).status, 'CAPTURED');
});

test('resolves a PENDING payment to FAILED with the decline reason', async () => {
  const { payment, paymentRepository, webhook, providerReference } = await pendingPayment();

  await webhook.execute(event(providerReference, 'FAILED', { declineReason: 'card_declined' }));

  const stored = await paymentRepository.findById(payment.id);
  assert.strictEqual(stored.status, 'FAILED');
  assert.strictEqual(stored.declineReason, 'card_declined');
});

test('ignores an event with the same id (provider retry)', async () => {
  const { payment, paymentRepository, webhook, providerReference } = await pendingPayment();
  const sameEvent = event(providerReference, 'AUTHORIZED');

  await webhook.execute(sameEvent);
  const transactionsAfterFirst = (await paymentRepository.findById(payment.id)).transactions.length;
  const duplicate = await webhook.execute(sameEvent);

  assert.strictEqual(duplicate.outcome, 'duplicate');
  assert.strictEqual(
    (await paymentRepository.findById(payment.id)).transactions.length,
    transactionsAfterFirst,
  );
});

test('two parallel deliveries of the same event id process it only once', async () => {
  const { payment, paymentRepository, webhook, providerReference } = await pendingPayment();
  const sameEvent = event(providerReference, 'AUTHORIZED');
  const transactionsBefore = (await paymentRepository.findById(payment.id)).transactions.length;

  const results = await Promise.all([webhook.execute(sameEvent), webhook.execute(sameEvent)]);

  assert.deepStrictEqual(results.map((result) => result.outcome).sort(), ['applied', 'duplicate']);
  const stored = await paymentRepository.findById(payment.id);
  assert.strictEqual(stored.status, 'AUTHORIZED');
  assert.strictEqual(stored.transactions.length, transactionsBefore + 1);
});

test('ignores an event whose provider reference matches no payment', async () => {
  const { webhook } = await pendingPayment();

  const result = await webhook.execute(event('ch_unknown', 'CAPTURED'));

  assert.strictEqual(result.outcome, 'ignored');
  assert.strictEqual(result.reason, 'payment_not_found');
});

test('a late event never rolls back a captured payment', async () => {
  const { payment, paymentRepository, webhook, providerReference } = await pendingPayment();
  await webhook.execute(event(providerReference, 'CAPTURED'));

  const late = await webhook.execute(event(providerReference, 'AUTHORIZED'));

  assert.strictEqual(late.outcome, 'ignored');
  assert.strictEqual(late.reason, 'invalid_transition');
  assert.strictEqual((await paymentRepository.findById(payment.id)).status, 'CAPTURED');
});

test('a late event never moves a refunded payment out of its terminal state', async () => {
  const { payment, paymentRepository, webhook, providerReference } = await pendingPayment();
  await webhook.execute(event(providerReference, 'CAPTURED'));
  await webhook.execute(event(providerReference, 'REFUNDED'));

  const late = await webhook.execute(event(providerReference, 'CAPTURED'));

  assert.strictEqual(late.outcome, 'ignored');
  assert.strictEqual(late.reason, 'terminal_status');
  assert.strictEqual((await paymentRepository.findById(payment.id)).status, 'REFUNDED');
});

test('ignores an invalid transition without throwing', async () => {
  const { payment, paymentRepository, webhook, providerReference } = await pendingPayment();

  const result = await webhook.execute(event(providerReference, 'REFUNDED'));

  assert.strictEqual(result.outcome, 'ignored');
  assert.strictEqual(result.reason, 'invalid_transition');
  assert.strictEqual((await paymentRepository.findById(payment.id)).status, 'PENDING');
});

test('an event with no mapped status is acknowledged without changes', async () => {
  const { payment, paymentRepository, webhook, providerReference } = await pendingPayment();

  const result = await webhook.execute(event(providerReference, null));

  assert.strictEqual(result.outcome, 'ignored');
  assert.strictEqual((await paymentRepository.findById(payment.id)).status, 'PENDING');
});

test('a declined token retried with 3-D Secure is authorized by the webhook (FAILED is not terminal)', async () => {
  const {
    AuthorizePaymentUseCase,
  } = require('../../../src/core/use-cases/AuthorizePaymentUseCase');
  const { Payment } = require('../../../src/core/domain/Payment');
  const paymentRepository = new InMemoryPaymentRepository();
  const answers = [
    { status: 'FAILED', providerReference: 'pi_declined', declineReason: 'card_declined' },
    { status: 'PENDING', providerReference: 'pi_3ds' },
  ];
  const authorizePayment = new AuthorizePaymentUseCase({
    paymentRepository,
    paymentProvider: { authorize: async () => answers.shift() },
  });
  const payment = await paymentRepository.save(
    Payment.init({
      purchaseId: PAYMENT_REQUEST.sessionId,
      eventSeatIds: ['A1'],
      expiresAt: '2030-01-01T00:00:00Z',
      amount: 150000,
      currency: 'MXN',
    }),
  );
  const card = { number: '4242424242424242', expiry: '12/30', cvv: '123' };
  await authorizePayment.execute({ token: payment.token, cardDetails: card, idempotencyKey: 'a1' });
  const retry = await authorizePayment.execute({
    token: payment.token,
    cardDetails: card,
    idempotencyKey: 'a2',
  });
  assert.strictEqual(retry.status, 'PENDING');
  assert.strictEqual(retry.payment.status, 'FAILED');

  const webhook = new HandleProviderWebhookUseCase({
    paymentRepository,
    processedEventStore: new InMemoryProcessedEventStore(),
  });
  const result = await webhook.execute(event('pi_3ds', 'AUTHORIZED'));

  assert.strictEqual(result.outcome, 'applied');
  assert.strictEqual((await paymentRepository.findById(payment.id)).status, 'AUTHORIZED');
});
