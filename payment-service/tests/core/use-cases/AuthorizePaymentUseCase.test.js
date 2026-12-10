const { test } = require('node:test');
const assert = require('node:assert');
const { setup } = require('./Fixtures');
const { AuthorizePaymentUseCase } = require('../../../src/core/use-cases/AuthorizePaymentUseCase');
const { CapturePaymentUseCase } = require('../../../src/core/use-cases/CapturePaymentUseCase');
const { Payment } = require('../../../src/core/domain/Payment');
const {
  InvalidPaymentTransitionError,
  PaymentNotFoundError,
  ProviderUnavailableError,
  ProviderRejectedRequestError,
  SessionExpiredError,
} = require('../../../src/core/domain/DomainErrors');

const GOOD_CARD = { number: '4242424242424242', expiry: '12/30', cvv: '123' };
const DECLINE_CARD = { number: '4000000000000002', expiry: '12/30', cvv: '123' };
const MAX_ATTEMPTS = 3;
const WINDOW_MS = 10 * 60 * 1000;
const T0 = new Date('2026-12-07T10:00:00Z');

function setupAuthorize(overrides) {
  const deps = setup(overrides);
  return {
    ...deps,
    authorizePayment: new AuthorizePaymentUseCase({
      ...deps,
      maxAttempts: MAX_ATTEMPTS,
      windowMs: WINDOW_MS,
    }),
  };
}

// The token of a purchase session, as POST /init issues it (anonymous buyer).
async function initializedPayment(paymentRepository) {
  return paymentRepository.save(
    Payment.init({
      purchaseId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001',
      eventSeatIds: ['A1'],
      // An hour after T0, so the attempt-window tests stay inside the session.
      expiresAt: '2026-12-07T11:00:00Z',
      amount: 150000,
      currency: 'MXN',
    }),
  );
}

function authorize(authorizePayment, payment, cardDetails = GOOD_CARD, overrides = {}) {
  return authorizePayment.execute({
    token: payment.token,
    cardDetails,
    idempotencyKey: `authorize-${Math.random()}`,
    now: T0,
    ...overrides,
  });
}

test('authorizes an INITIALIZED token by the token alone, with no user (200 path)', async () => {
  const { paymentRepository, authorizePayment, paymentProvider } = setupAuthorize();
  const payment = await initializedPayment(paymentRepository);
  assert.strictEqual(payment.userId, null);

  const result = await authorize(authorizePayment, payment);

  assert.strictEqual(result.status, 'AUTHORIZED');
  assert.strictEqual(result.payment.status, 'AUTHORIZED');
  assert.strictEqual(result.payment.authorizeAttempts, 1);
  assert.strictEqual(paymentProvider.calls.authorize, 1);
});

test('a declined card keeps the token: the payment stays FAILED and retryable', async () => {
  const { paymentRepository, authorizePayment } = setupAuthorize();
  const payment = await initializedPayment(paymentRepository);

  const result = await authorize(authorizePayment, payment, DECLINE_CARD, {
    idempotencyKey: 'authorize-decline-1',
  });

  assert.strictEqual(result.status, 'DECLINED');
  assert.strictEqual(result.payment.status, 'FAILED');
  assert.strictEqual(result.payment.authorizeAttempts, 1);
  assert.strictEqual(result.payment.declineReason, 'card_declined');

  // The same token authorizes with another card afterwards.
  const retried = await authorize(authorizePayment, payment, GOOD_CARD, {
    idempotencyKey: 'authorize-retry-1',
  });
  assert.strictEqual(retried.status, 'AUTHORIZED');
});

test('the third decline in the window voids the token (429 path)', async () => {
  const { paymentRepository, authorizePayment, paymentProvider } = setupAuthorize();
  const payment = await initializedPayment(paymentRepository);

  const first = await authorize(authorizePayment, payment, DECLINE_CARD, {
    idempotencyKey: 'authorize-void-1',
  });
  const second = await authorize(authorizePayment, payment, DECLINE_CARD, {
    idempotencyKey: 'authorize-void-2',
  });
  const third = await authorize(authorizePayment, payment, DECLINE_CARD, {
    idempotencyKey: 'authorize-void-3',
  });

  assert.strictEqual(first.status, 'DECLINED');
  assert.strictEqual(second.status, 'DECLINED');
  assert.strictEqual(third.status, 'VOID');
  assert.strictEqual(third.payment.status, 'VOID');
  assert.strictEqual(third.payment.authorizeAttempts, 3);

  // A VOID token no longer authorizes, and the provider is not called again.
  const callsBefore = paymentProvider.calls.authorize;
  const again = await authorize(authorizePayment, payment, GOOD_CARD, {
    idempotencyKey: 'authorize-void-4',
  });
  assert.strictEqual(again.status, 'VOID');
  assert.strictEqual(paymentProvider.calls.authorize, callsBefore);
});

test('a VOID payment cannot be captured', async () => {
  const deps = setupAuthorize();
  const capturePayment = new CapturePaymentUseCase(deps);
  const payment = await initializedPayment(deps.paymentRepository);
  for (const [index] of [1, 2, 3].entries()) {
    await authorize(deps.authorizePayment, payment, DECLINE_CARD, {
      idempotencyKey: `authorize-void-c-${index}`,
    });
  }

  await assert.rejects(
    capturePayment.execute({
      paymentId: payment.id,
      idempotencyKey: 'capture-void',
    }),
    InvalidPaymentTransitionError,
  );
});

test('an already AUTHORIZED payment answers AUTHORIZED without calling the provider', async () => {
  const { paymentRepository, authorizePayment, paymentProvider } = setupAuthorize();
  const payment = await initializedPayment(paymentRepository);
  const first = await authorize(authorizePayment, payment);
  assert.strictEqual(first.alreadyAuthorized, undefined);
  const callsBefore = paymentProvider.calls.authorize;

  const result = await authorize(authorizePayment, payment);

  assert.strictEqual(result.status, 'AUTHORIZED');
  assert.strictEqual(result.alreadyAuthorized, true);
  assert.strictEqual(paymentProvider.calls.authorize, callsBefore);
});

test('a CAPTURED payment cannot be authorized', async () => {
  const { authorizePayment, paymentRepository } = setupAuthorize();
  const payment = (await authorize(authorizePayment, await initializedPayment(paymentRepository)))
    .payment;
  payment.capture('ch_1');
  await paymentRepository.save(payment);

  await assert.rejects(authorize(authorizePayment, payment), InvalidPaymentTransitionError);
});

test('a provider outage does not count as an attempt', async () => {
  const { authorizePayment, paymentRepository } = setupAuthorize({
    authorize: async () => {
      throw new ProviderUnavailableError();
    },
  });
  const payment = await initializedPayment(paymentRepository);

  await assert.rejects(authorize(authorizePayment, payment), ProviderUnavailableError);

  const reloaded = await paymentRepository.findById(payment.id);
  assert.strictEqual(reloaded.authorizeAttempts, 0);
  assert.strictEqual(reloaded.status, 'INITIALIZED');
});

test('a provider-rejected request (e.g. raw card data refused) is not a decline or an attempt', async () => {
  const { authorizePayment, paymentRepository } = setupAuthorize({
    authorize: async () => {
      throw new ProviderRejectedRequestError();
    },
  });
  const payment = await initializedPayment(paymentRepository);

  await assert.rejects(authorize(authorizePayment, payment), ProviderRejectedRequestError);

  const reloaded = await paymentRepository.findById(payment.id);
  assert.strictEqual(reloaded.authorizeAttempts, 0);
  assert.strictEqual(reloaded.status, 'INITIALIZED');
});

test('the attempt window resets once it expires', async () => {
  const { paymentRepository, authorizePayment } = setupAuthorize();
  const payment = await initializedPayment(paymentRepository);
  const at = (minutes, key) => ({
    idempotencyKey: key,
    now: new Date(T0.getTime() + minutes * 60 * 1000),
  });

  await authorize(authorizePayment, payment, DECLINE_CARD, at(0, 'authorize-window-1'));
  await authorize(authorizePayment, payment, DECLINE_CARD, at(1, 'authorize-window-2'));
  // Ten minutes after the window opened, the count restarts: this is attempt 1 of
  // the new window, so the payment is FAILED, not VOID.
  const third = await authorize(
    authorizePayment,
    payment,
    DECLINE_CARD,
    at(10, 'authorize-window-3'),
  );

  assert.strictEqual(third.status, 'DECLINED');
  assert.strictEqual(third.payment.authorizeAttempts, 1);
});

test('only an issued token resolves: unknown tokens and bare payment ids are not found', async () => {
  const { paymentRepository, authorizePayment } = setupAuthorize();
  const payment = await initializedPayment(paymentRepository);

  for (const [index, token] of [
    'pay_tok_unknownunknownunknownunknownunknownunkn',
    `pay_tok_${payment.id}`,
    payment.id,
    'not-a-token',
  ].entries()) {
    await assert.rejects(
      authorize(authorizePayment, payment, GOOD_CARD, {
        token,
        idempotencyKey: `authorize-unknown-${index}`,
      }),
      PaymentNotFoundError,
    );
  }
});

test('an expired token is voided and never reaches the provider (C1, C6)', async () => {
  const { paymentRepository, authorizePayment, paymentProvider } = setupAuthorize();
  const payment = await initializedPayment(paymentRepository);

  await assert.rejects(
    authorize(authorizePayment, payment, GOOD_CARD, { now: new Date('2026-12-07T11:00:00Z') }),
    SessionExpiredError,
  );

  assert.strictEqual(paymentProvider.calls.authorize, 0);
  const reloaded = await paymentRepository.findById(payment.id);
  assert.strictEqual(reloaded.status, 'VOID');
  assert.strictEqual(reloaded.authorizeAttempts, 0, 'an expired call is not an attempt');
});

test('an expired AUTHORIZED token stays AUTHORIZED until the sweep releases the hold', async () => {
  const { paymentRepository, authorizePayment } = setupAuthorize();
  const payment = await initializedPayment(paymentRepository);
  await authorize(authorizePayment, payment);

  await assert.rejects(
    authorize(authorizePayment, payment, GOOD_CARD, { now: new Date('2026-12-07T12:00:00Z') }),
    SessionExpiredError,
  );
  assert.strictEqual((await paymentRepository.findById(payment.id)).status, 'AUTHORIZED');
});
