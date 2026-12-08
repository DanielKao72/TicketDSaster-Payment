const { test } = require('node:test');
const assert = require('node:assert');
const { Payment } = require('../../../src/core/domain/Payment');
const { PAYMENT_STATUSES } = require('../../../src/core/domain/PaymentStatus');
const {
  InvalidMoneyError,
  InvalidPaymentTransitionError,
} = require('../../../src/core/domain/DomainErrors');

const VALID_PAYMENT = {
  sessionId: '00000000-0000-0000-0000-000000000001',
  userId: '00000000-0000-0000-0000-000000000002',
  amount: 150000,
  currency: 'MXN',
};

function paymentIn(status) {
  return Payment.fromPersistence({ ...VALID_PAYMENT, id: 'payment-1', status });
}

test('Payment.create starts in PENDING', () => {
  const payment = Payment.create(VALID_PAYMENT);

  assert.strictEqual(payment.status, 'PENDING');
  assert.strictEqual(payment.amount, 150000);
  assert.strictEqual(payment.currency, 'MXN');
});

test('PENDING → AUTHORIZED → CAPTURED → REFUNDED is allowed', () => {
  const payment = Payment.create(VALID_PAYMENT);

  payment.authorize();
  payment.capture();
  payment.refund();

  assert.strictEqual(payment.status, 'REFUNDED');
});

test('PENDING → CAPTURED is allowed (provider captures in one step)', () => {
  const payment = Payment.create(VALID_PAYMENT);

  payment.capture();

  assert.strictEqual(payment.status, 'CAPTURED');
});

test('PENDING → FAILED and AUTHORIZED → FAILED are allowed', () => {
  const pending = Payment.create(VALID_PAYMENT);
  const authorized = paymentIn('AUTHORIZED');

  pending.fail();
  authorized.fail();

  assert.strictEqual(pending.status, 'FAILED');
  assert.strictEqual(authorized.status, 'FAILED');
});

test('invalid transitions throw InvalidPaymentTransitionError', () => {
  const cases = [
    ['CAPTURED', (p) => p.authorize()],
    ['FAILED', (p) => p.capture()],
    ['PENDING', (p) => p.refund()],
    ['AUTHORIZED', (p) => p.refund()],
    ['CAPTURED', (p) => p.fail()],
  ];

  for (const [status, transition] of cases) {
    const payment = paymentIn(status);
    assert.throws(() => transition(payment), InvalidPaymentTransitionError);
    assert.strictEqual(payment.status, status);
  }
});

test('REFUNDED is terminal', () => {
  const transitions = ['authorize', 'capture', 'fail', 'refund'];

  for (const transition of transitions) {
    assert.throws(() => paymentIn('REFUNDED')[transition](), InvalidPaymentTransitionError);
  }
});

test('invalid money is rejected', () => {
  const invalid = [
    { amount: 10.5 },
    { amount: 0 },
    { amount: -100 },
    { amount: '1000' },
    { currency: 'usd' },
    { currency: 'MXNN' },
  ];

  for (const override of invalid) {
    assert.throws(() => Payment.create({ ...VALID_PAYMENT, ...override }), InvalidMoneyError);
  }
});

test('toSnapshot round-trips through fromPersistence', () => {
  const snapshot = paymentIn('AUTHORIZED').toSnapshot();

  assert.deepStrictEqual(Payment.fromPersistence(snapshot).toSnapshot(), snapshot);
});

test('PAYMENT_STATUSES matches the payment_status enum', () => {
  assert.deepStrictEqual(PAYMENT_STATUSES, [
    'INITIALIZED',
    'PENDING',
    'AUTHORIZED',
    'CAPTURED',
    'FAILED',
    'REFUNDED',
    'VOID',
  ]);
});

test('Payment.create assigns an id', () => {
  const first = Payment.create(VALID_PAYMENT);
  const second = Payment.create(VALID_PAYMENT);

  assert.match(first.id, /^[0-9a-f-]{36}$/);
  assert.notStrictEqual(first.id, second.id);
});

test('each transition records its Transaction', () => {
  const payment = Payment.create(VALID_PAYMENT);

  payment.authorize('ch_1');
  payment.capture('ch_1');
  payment.refund('re_1');

  assert.deepStrictEqual(
    payment.transactions.map(({ type, status, amount, providerReference }) => [
      type,
      status,
      amount,
      providerReference,
    ]),
    [
      ['CHARGE', 'SUCCEEDED', 150000, 'ch_1'],
      ['CAPTURE', 'SUCCEEDED', 150000, 'ch_1'],
      ['REFUND', 'SUCCEEDED', 150000, 're_1'],
    ],
  );
});

test('chargeReference is the reference of the successful charge', () => {
  const payment = Payment.create(VALID_PAYMENT);
  assert.strictEqual(payment.chargeReference, null);

  payment.authorize('ch_1');

  assert.strictEqual(payment.chargeReference, 'ch_1');
});

test('fail keeps the decline reason and records a failed CHARGE or CAPTURE', () => {
  const declinedCharge = Payment.create(VALID_PAYMENT);
  const declinedCapture = Payment.create(VALID_PAYMENT);
  declinedCapture.authorize('ch_1');

  declinedCharge.fail('card_declined', 'ch_0');
  declinedCapture.fail('expired_authorization', 'ch_1');

  assert.strictEqual(declinedCharge.declineReason, 'card_declined');
  assert.strictEqual(declinedCharge.transactions.at(-1).type, 'CHARGE');
  assert.strictEqual(declinedCapture.transactions.at(-1).type, 'CAPTURE');
  assert.strictEqual(declinedCapture.transactions.at(-1).status, 'FAILED');
});

test('declineRefund keeps the payment CAPTURED and only applies to captured payments', () => {
  const payment = paymentIn('CAPTURED');

  payment.declineRefund('refund_window_expired', 're_1');

  assert.strictEqual(payment.status, 'CAPTURED');
  assert.strictEqual(payment.declineReason, 'refund_window_expired');
  assert.strictEqual(payment.transactions.at(-1).status, 'FAILED');
  assert.throws(() => paymentIn('AUTHORIZED').declineRefund('x'), InvalidPaymentTransitionError);
});

test('awaitProviderResult records a PENDING transaction without changing the status', () => {
  const payment = Payment.create(VALID_PAYMENT);

  payment.awaitProviderResult('CHARGE', 'ch_1');

  assert.strictEqual(payment.status, 'PENDING');
  assert.strictEqual(payment.transactions.at(-1).status, 'PENDING');
});

test('assertCanTransitionTo rejects without changing anything', () => {
  const payment = paymentIn('FAILED');

  assert.throws(() => payment.assertCanTransitionTo('CAPTURED'), InvalidPaymentTransitionError);
  assert.strictEqual(payment.status, 'FAILED');
  assert.strictEqual(payment.transactions.length, 0);
});

test('transactions cannot be mutated from outside', () => {
  const payment = Payment.create(VALID_PAYMENT);

  payment.transactions.push({ type: 'REFUND' });

  assert.strictEqual(payment.transactions.length, 0);
});

test('VOID is terminal: INITIALIZED, PENDING and FAILED void directly, nothing leaves VOID', () => {
  const initialized = paymentIn('INITIALIZED');
  const pending = Payment.create(VALID_PAYMENT);
  const failed = paymentIn('FAILED');
  const voided = paymentIn('VOID');

  initialized.void();
  pending.void();
  failed.void();

  assert.strictEqual(initialized.status, 'VOID');
  assert.strictEqual(pending.status, 'VOID');
  assert.strictEqual(failed.status, 'VOID');
  for (const transition of ['authorize', 'capture', 'fail', 'refund', 'void']) {
    assert.throws(() => voided[transition](), InvalidPaymentTransitionError);
  }
  for (const status of ['CAPTURED', 'REFUNDED']) {
    assert.throws(() => paymentIn(status).void(), InvalidPaymentTransitionError);
  }
});

test('an AUTHORIZED payment voids only once the provider released the hold', () => {
  const authorized = paymentIn('AUTHORIZED');

  // void() would drop the hold at the provider: it is refused.
  assert.throws(() => authorized.void(), InvalidPaymentTransitionError);
  assert.strictEqual(authorized.status, 'AUTHORIZED');

  authorized.voidAuthorization('ch_1');

  assert.strictEqual(authorized.status, 'VOID');
  assert.deepStrictEqual(
    authorized.transactions.map(({ type, status, providerReference }) => ({
      type,
      status,
      providerReference,
    })),
    [{ type: 'VOID', status: 'SUCCEEDED', providerReference: 'ch_1' }],
  );
  for (const status of ['INITIALIZED', 'PENDING', 'FAILED', 'CAPTURED', 'VOID']) {
    assert.throws(() => paymentIn(status).voidAuthorization('ch_1'), InvalidPaymentTransitionError);
  }
});

test('Payment.init issues an INITIALIZED random token with its seats and expiry', () => {
  const payment = Payment.init({
    purchaseId: VALID_PAYMENT.sessionId,
    eventSeatIds: ['seat-2', 'seat-1'],
    expiresAt: '2026-12-07T20:00:00Z',
    amount: 150000,
    currency: 'MXN',
  });

  assert.strictEqual(payment.status, 'INITIALIZED');
  // 256 random bits in base64url, never derived from the payment id (issue #40).
  assert.match(payment.token, /^pay_tok_[A-Za-z0-9_-]{43}$/);
  assert.ok(!payment.token.includes(payment.id));
  // The buyer is anonymous: a purchase-flow payment has no user.
  assert.strictEqual(payment.userId, null);
  assert.strictEqual(payment.sessionId, VALID_PAYMENT.sessionId);
  assert.strictEqual(payment.expiresAt, '2026-12-07T20:00:00.000Z');
  assert.ok(payment.hasSameSeats(['seat-1', 'seat-2']));
  assert.ok(!payment.hasSameSeats(['seat-1']));
  const other = Payment.init({
    purchaseId: VALID_PAYMENT.sessionId,
    eventSeatIds: ['seat-1'],
    expiresAt: '2026-12-07T20:00:00Z',
    amount: 150000,
    currency: 'MXN',
  });
  assert.notStrictEqual(other.token, payment.token);
  assert.throws(
    () => Payment.init({ ...VALID_PAYMENT, purchaseId: VALID_PAYMENT.sessionId, amount: 0 }),
    InvalidMoneyError,
  );
});

test('an INITIALIZED token can be authorized, captured at once or declined', () => {
  const authorized = paymentIn('INITIALIZED');
  authorized.authorize('ch_1');
  assert.strictEqual(authorized.status, 'AUTHORIZED');

  const captured = paymentIn('INITIALIZED');
  captured.capture('ch_2');
  assert.strictEqual(captured.status, 'CAPTURED');

  const declined = paymentIn('INITIALIZED');
  declined.recordAuthorizationAttempt({ now: new Date(), windowMs: 60_000 });
  declined.declineAuthorizationAttempt('card_declined', 'ch_3', 3);
  assert.strictEqual(declined.status, 'FAILED');
});

test('a FAILED payment can be authorized again (retry with another card)', () => {
  const payment = paymentIn('FAILED');

  payment.authorize('ch_2');

  assert.strictEqual(payment.status, 'AUTHORIZED');
  assert.strictEqual(payment.chargeReference, 'ch_2');
});

test('declined authorization attempts count and void at the limit', () => {
  const payment = Payment.create(VALID_PAYMENT);

  payment.recordAuthorizationAttempt({ now: new Date('2026-12-07T10:00:00Z'), windowMs: 600_000 });
  payment.declineAuthorizationAttempt('card_declined', 'ch_0', 3);

  assert.strictEqual(payment.status, 'FAILED');
  assert.strictEqual(payment.authorizeAttempts, 1);
  assert.strictEqual(payment.declineReason, 'card_declined');
  assert.strictEqual(payment.transactions.at(-1).status, 'FAILED');
  assert.strictEqual(payment.transactions.at(-1).type, 'CHARGE');

  payment.recordAuthorizationAttempt({ now: new Date('2026-12-07T10:01:00Z'), windowMs: 600_000 });
  payment.declineAuthorizationAttempt('card_declined', 'ch_0', 3);
  assert.strictEqual(payment.status, 'FAILED');
  assert.strictEqual(payment.authorizeAttempts, 2);

  // The third decline in the window voids the token instead of failing it.
  payment.recordAuthorizationAttempt({ now: new Date('2026-12-07T10:02:00Z'), windowMs: 600_000 });
  payment.declineAuthorizationAttempt('card_declined', 'ch_0', 3);

  assert.strictEqual(payment.status, 'VOID');
  assert.strictEqual(payment.authorizeAttempts, 3);
});

test('a declined attempt on a FAILED payment keeps it FAILED and retryable', () => {
  const payment = paymentIn('FAILED');

  payment.recordAuthorizationAttempt({ now: new Date('2026-12-07T10:00:00Z'), windowMs: 600_000 });
  payment.declineAuthorizationAttempt('card_declined', 'ch_0', 3);

  assert.strictEqual(payment.status, 'FAILED');
  assert.strictEqual(payment.authorizeAttempts, 1);
});

test('the attempt window resets once it expires', () => {
  const payment = Payment.create(VALID_PAYMENT);
  const windowMs = 600_000;

  payment.recordAuthorizationAttempt({ now: new Date('2026-12-07T10:00:00Z'), windowMs });
  payment.recordAuthorizationAttempt({ now: new Date('2026-12-07T10:09:00Z'), windowMs });
  assert.strictEqual(payment.authorizeAttempts, 2);
  assert.strictEqual(
    payment.authorizeAttemptsWindowStartedAt.toISOString(),
    '2026-12-07T10:00:00.000Z',
  );

  // Ten minutes after the window opened, the next attempt starts a new window.
  payment.recordAuthorizationAttempt({ now: new Date('2026-12-07T10:10:00Z'), windowMs });
  assert.strictEqual(payment.authorizeAttempts, 1);
  assert.strictEqual(
    payment.authorizeAttemptsWindowStartedAt.toISOString(),
    '2026-12-07T10:10:00.000Z',
  );
});

test('attempt counting round-trips through toSnapshot', () => {
  const payment = Payment.create(VALID_PAYMENT);
  payment.recordAuthorizationAttempt({ now: new Date('2026-12-07T10:00:00Z'), windowMs: 600_000 });

  const restored = Payment.fromPersistence(payment.toSnapshot());

  assert.strictEqual(restored.authorizeAttempts, 1);
  assert.strictEqual(
    restored.authorizeAttemptsWindowStartedAt.toISOString(),
    '2026-12-07T10:00:00.000Z',
  );
});

test('isExpired compares the session deadline with now; no deadline never expires', () => {
  const payment = Payment.init({
    purchaseId: VALID_PAYMENT.sessionId,
    eventSeatIds: ['seat-1'],
    expiresAt: '2026-12-07T10:10:00Z',
    amount: 150000,
    currency: 'MXN',
  });

  assert.strictEqual(payment.isExpired(new Date('2026-12-07T10:09:59.999Z')), false);
  assert.strictEqual(payment.isExpired(new Date('2026-12-07T10:10:00Z')), true);
  assert.strictEqual(Payment.create(VALID_PAYMENT).isExpired(new Date('2100-01-01')), false);
});
