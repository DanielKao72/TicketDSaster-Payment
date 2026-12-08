const { test } = require('node:test');
const assert = require('node:assert');
const { USER_ID, OTHER_USER_ID, PAYMENT_REQUEST, setup } = require('./Fixtures');
const { FakePaymentProvider } = require('../../../src/adapters/providers/FakePaymentProvider');
const {
  AuthorizePaymentUseCase,
  resolvePaymentToken,
} = require('../../../src/core/use-cases/AuthorizePaymentUseCase');
const { CapturePaymentUseCase } = require('../../../src/core/use-cases/CapturePaymentUseCase');
const {
  InvalidPaymentTransitionError,
  PaymentNotFoundError,
  PaymentAccessDeniedError,
  ProviderUnavailableError,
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

async function declinedPayment(createPayment) {
  return createPayment.execute({ ...PAYMENT_REQUEST, paymentMethodToken: 'tok_decline' });
}

function authorize(authorizePayment, payment, cardDetails = GOOD_CARD, overrides = {}) {
  return authorizePayment.execute({
    userId: USER_ID,
    token: `pay_tok_${payment.id}`,
    cardDetails,
    idempotencyKey: `authorize-${Math.random()}`,
    now: T0,
    ...overrides,
  });
}

test('authorizes a declined payment again with another card (200 path)', async () => {
  const { createPayment, authorizePayment, paymentProvider } = setupAuthorize();
  const payment = await declinedPayment(createPayment);
  assert.strictEqual(payment.status, 'FAILED');

  const result = await authorize(authorizePayment, payment);

  assert.strictEqual(result.status, 'AUTHORIZED');
  assert.strictEqual(result.payment.status, 'AUTHORIZED');
  assert.strictEqual(result.payment.authorizeAttempts, 1);
  assert.strictEqual(paymentProvider.calls.authorize, 2); // create + authorize
});

test('the token may be a bare payment id', async () => {
  const { createPayment, authorizePayment } = setupAuthorize();
  const payment = await declinedPayment(createPayment);

  const result = await authorizePayment.execute({
    userId: USER_ID,
    token: payment.id,
    cardDetails: GOOD_CARD,
    idempotencyKey: 'authorize-bare',
    now: T0,
  });

  assert.strictEqual(result.status, 'AUTHORIZED');
});

test('a declined card keeps the token: the payment stays FAILED and retryable', async () => {
  const { createPayment, authorizePayment, bookingNotifier } = setupAuthorize();
  const payment = await declinedPayment(createPayment);
  const notifiedBefore = bookingNotifier.calls.length;

  const result = await authorize(authorizePayment, payment, DECLINE_CARD, {
    idempotencyKey: 'authorize-decline-1',
  });

  assert.strictEqual(result.status, 'DECLINED');
  assert.strictEqual(result.payment.status, 'FAILED');
  assert.strictEqual(result.payment.authorizeAttempts, 1);
  assert.strictEqual(result.payment.declineReason, 'card_declined');
  // A decline notifies Booking, like a decline through POST /payments.
  assert.strictEqual(bookingNotifier.calls.length, notifiedBefore + 1);
  assert.strictEqual(bookingNotifier.calls.at(-1).status, 'FAILED');

  // The same token authorizes with another card afterwards.
  const retried = await authorize(authorizePayment, payment, GOOD_CARD, {
    idempotencyKey: 'authorize-retry-1',
  });
  assert.strictEqual(retried.status, 'AUTHORIZED');
});

test('the third decline in the window voids the token (429 path)', async () => {
  const { createPayment, authorizePayment, paymentProvider, bookingNotifier } = setupAuthorize();
  const payment = await declinedPayment(createPayment);

  const first = await authorize(authorizePayment, payment, DECLINE_CARD, {
    idempotencyKey: 'authorize-void-1',
  });
  const second = await authorize(authorizePayment, payment, DECLINE_CARD, {
    idempotencyKey: 'authorize-void-2',
  });
  const notifiedBefore = bookingNotifier.calls.length;
  const third = await authorize(authorizePayment, payment, DECLINE_CARD, {
    idempotencyKey: 'authorize-void-3',
  });

  assert.strictEqual(first.status, 'DECLINED');
  assert.strictEqual(second.status, 'DECLINED');
  assert.strictEqual(third.status, 'VOID');
  assert.strictEqual(third.payment.status, 'VOID');
  assert.strictEqual(third.payment.authorizeAttempts, 3);
  // VOID is not in NOTIFY_STATUSES (Booking has not confirmed it): the voiding
  // decline is not notified. Adding it is a follow-up with Booking.
  assert.strictEqual(bookingNotifier.calls.length, notifiedBefore);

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
  const payment = await declinedPayment(deps.createPayment);
  for (const [index] of [1, 2, 3].entries()) {
    await authorize(deps.authorizePayment, payment, DECLINE_CARD, {
      idempotencyKey: `authorize-void-c-${index}`,
    });
  }

  await assert.rejects(
    capturePayment.execute({
      userId: USER_ID,
      paymentId: payment.id,
      idempotencyKey: 'capture-void',
    }),
    InvalidPaymentTransitionError,
  );
});

test('an already AUTHORIZED payment answers AUTHORIZED without calling the provider', async () => {
  const { createPayment, authorizePayment, paymentProvider } = setupAuthorize();
  const payment = await createPayment.execute(PAYMENT_REQUEST);
  assert.strictEqual(payment.status, 'AUTHORIZED');
  const callsBefore = paymentProvider.calls.authorize;

  const result = await authorize(authorizePayment, payment);

  assert.strictEqual(result.status, 'AUTHORIZED');
  assert.strictEqual(result.alreadyAuthorized, true);
  assert.strictEqual(paymentProvider.calls.authorize, callsBefore);
});

test('a CAPTURED payment cannot be authorized', async () => {
  const { createPayment, authorizePayment, paymentRepository } = setupAuthorize();
  const payment = await createPayment.execute(PAYMENT_REQUEST);
  payment.capture('ch_1');
  await paymentRepository.save(payment);

  await assert.rejects(authorize(authorizePayment, payment), InvalidPaymentTransitionError);
});

test('a provider outage does not count as an attempt', async () => {
  const fake = new FakePaymentProvider();
  const { createPayment, authorizePayment, paymentRepository } = setupAuthorize({
    authorize: async (request) => {
      // Only the /authorize calls fail: creating the declined payment must work.
      if (request.idempotencyKey.startsWith('authorize-')) {
        throw new ProviderUnavailableError();
      }
      return fake.authorize(request);
    },
  });
  const payment = await declinedPayment(createPayment);

  await assert.rejects(authorize(authorizePayment, payment), ProviderUnavailableError);

  const reloaded = await paymentRepository.findById(payment.id);
  assert.strictEqual(reloaded.authorizeAttempts, 0);
  assert.strictEqual(reloaded.status, 'FAILED');
});

test('the attempt window resets once it expires', async () => {
  const { createPayment, authorizePayment } = setupAuthorize();
  const payment = await declinedPayment(createPayment);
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

test('unknown or malformed tokens are not found, and only the owner can authorize', async () => {
  const { createPayment, authorizePayment } = setupAuthorize();
  const payment = await declinedPayment(createPayment);

  await assert.rejects(
    authorize(authorizePayment, payment, GOOD_CARD, {
      token: 'pay_tok_bbbbbbbb-bbbb-4bbb-8bbb-000000000000',
      idempotencyKey: 'authorize-unknown',
    }),
    PaymentNotFoundError,
  );
  await assert.rejects(
    authorize(authorizePayment, payment, GOOD_CARD, {
      token: 'not-a-token',
      idempotencyKey: 'authorize-malformed',
    }),
    PaymentNotFoundError,
  );
  await assert.rejects(
    authorize(authorizePayment, payment, GOOD_CARD, {
      userId: OTHER_USER_ID,
      idempotencyKey: 'authorize-foreign',
    }),
    PaymentAccessDeniedError,
  );
});

test('resolvePaymentToken accepts pay_tok_ and bare ids', () => {
  const id = '3f0b6a1e-8c1d-4c55-9b39-0d6c1b0f8a21';

  assert.strictEqual(resolvePaymentToken(`pay_tok_${id}`), id);
  assert.strictEqual(resolvePaymentToken(id), id);
  assert.throws(() => resolvePaymentToken('pay_tok_nope'), PaymentNotFoundError);
  assert.throws(() => resolvePaymentToken(''), PaymentNotFoundError);
});
