const { test } = require('node:test');
const assert = require('node:assert');
const { setup } = require('./Fixtures');
const { InitPaymentUseCase } = require('../../../src/core/use-cases/InitPaymentUseCase');
const { AuthorizePaymentUseCase } = require('../../../src/core/use-cases/AuthorizePaymentUseCase');
const { CapturePaymentUseCase } = require('../../../src/core/use-cases/CapturePaymentUseCase');
const {
  InvalidPaymentTransitionError,
  ProviderUnavailableError,
  SessionExpiredError,
} = require('../../../src/core/domain/DomainErrors');

const PURCHASE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001';
const GOOD_CARD = { number: '4242424242424242', expiry: '12/30', cvv: '123' };
const INIT_REQUEST = {
  purchaseId: PURCHASE_ID,
  expiresAt: '2030-01-01T00:00:00.000Z',
  eventSeatIds: ['seat-1', 'seat-2'],
  amount: 150000,
  currency: 'MXN',
};

function setupInit(overrides) {
  const deps = setup(overrides);
  return {
    ...deps,
    initPayment: new InitPaymentUseCase(deps),
    authorizePayment: new AuthorizePaymentUseCase(deps),
    capturePayment: new CapturePaymentUseCase(deps),
  };
}

async function authorizeToken({ authorizePayment }, token, key = 'authorize-1') {
  return authorizePayment.execute({
    token,
    cardDetails: GOOD_CARD,
    idempotencyKey: key,
  });
}

test('issues an INITIALIZED random token with no user (anonymous buyer)', async () => {
  const { initPayment } = setupInit();

  const { created, payment } = await initPayment.execute(INIT_REQUEST);

  assert.strictEqual(created, true);
  assert.strictEqual(payment.status, 'INITIALIZED');
  assert.match(payment.token, /^pay_tok_[A-Za-z0-9_-]{43}$/);
  assert.ok(!payment.token.includes(payment.id), 'the token is not derived from the id');
  assert.strictEqual(payment.userId, null);
  assert.strictEqual(payment.amount, 150000);
  assert.strictEqual(payment.expiresAt, INIT_REQUEST.expiresAt);
});

test('the same purchase and seats (in any order) return the same token', async () => {
  const { initPayment } = setupInit();
  const first = await initPayment.execute(INIT_REQUEST);

  const second = await initPayment.execute({
    ...INIT_REQUEST,
    eventSeatIds: ['seat-2', 'seat-1'],
  });

  assert.strictEqual(second.created, false);
  assert.strictEqual(second.payment.token, first.payment.token);
});

test('different seats void the previous token and issue a new one', async () => {
  const { initPayment, paymentRepository, paymentProvider } = setupInit();
  const first = await initPayment.execute(INIT_REQUEST);

  const second = await initPayment.execute({ ...INIT_REQUEST, eventSeatIds: ['seat-3'] });

  assert.strictEqual(second.created, true);
  assert.notStrictEqual(second.payment.token, first.payment.token);
  assert.strictEqual((await paymentRepository.findById(first.payment.id)).status, 'VOID');
  // Nothing was authorized, so there was no hold to release.
  assert.strictEqual(paymentProvider.calls.voidAuthorization, 0);
});

test('a VOID token is replaced even with the same seats', async () => {
  const { initPayment, paymentRepository } = setupInit();
  const first = await initPayment.execute(INIT_REQUEST);
  const voided = await paymentRepository.findById(first.payment.id);
  voided.void();
  await paymentRepository.save(voided);

  const second = await initPayment.execute(INIT_REQUEST);

  assert.strictEqual(second.created, true);
  assert.notStrictEqual(second.payment.token, first.payment.token);
});

test('a declined (FAILED) token is voided when replaced, so it cannot be retried', async () => {
  const { initPayment, authorizePayment, paymentRepository } = setupInit();
  const first = await initPayment.execute(INIT_REQUEST);
  const declined = await authorizePayment.execute({
    token: first.payment.token,
    cardDetails: { number: '4000000000000002', expiry: '12/30', cvv: '123' },
    idempotencyKey: 'authorize-decline',
  });
  assert.strictEqual(declined.status, 'DECLINED');

  await initPayment.execute({ ...INIT_REQUEST, eventSeatIds: ['seat-3'] });

  assert.strictEqual((await paymentRepository.findById(first.payment.id)).status, 'VOID');
});

test('the /init token authorizes through PATCH /authorize', async () => {
  const deps = setupInit();
  const { payment } = await deps.initPayment.execute(INIT_REQUEST);

  const result = await authorizeToken(deps, payment.token);

  assert.strictEqual(result.status, 'AUTHORIZED');
  assert.strictEqual(result.payment.id, payment.id);
  assert.strictEqual(deps.paymentProvider.calls.authorize, 1);
});

test('replacing an AUTHORIZED token releases the hold at the provider first', async () => {
  const deps = setupInit();
  const { payment } = await deps.initPayment.execute(INIT_REQUEST);
  const authorized = await authorizeToken(deps, payment.token);

  const second = await deps.initPayment.execute({ ...INIT_REQUEST, eventSeatIds: ['seat-3'] });

  assert.strictEqual(second.created, true);
  assert.strictEqual(deps.paymentProvider.calls.voidAuthorization, 1);
  const old = await deps.paymentRepository.findById(payment.id);
  assert.strictEqual(old.status, 'VOID');
  const release = old.transactions.at(-1);
  assert.strictEqual(release.type, 'VOID');
  assert.strictEqual(release.status, 'SUCCEEDED');
  assert.strictEqual(release.providerReference, authorized.payment.chargeReference);
});

test('if the provider cannot release the hold, nothing changes (502)', async () => {
  const deps = setupInit({
    voidAuthorization: async () => {
      throw new ProviderUnavailableError();
    },
  });
  const { payment } = await deps.initPayment.execute(INIT_REQUEST);
  await authorizeToken(deps, payment.token);

  await assert.rejects(
    () => deps.initPayment.execute({ ...INIT_REQUEST, eventSeatIds: ['seat-3'] }),
    ProviderUnavailableError,
  );

  assert.strictEqual((await deps.paymentRepository.findById(payment.id)).status, 'AUTHORIZED');
  assert.strictEqual(
    (await deps.paymentRepository.findBySessionId(PURCHASE_ID)).id,
    payment.id,
    'no new token was issued',
  );
});

test('a provider answer other than VOID does not void the payment', async () => {
  const deps = setupInit({
    voidAuthorization: async () => ({ status: 'FAILED', providerReference: 'ch_x' }),
  });
  const { payment } = await deps.initPayment.execute(INIT_REQUEST);
  await authorizeToken(deps, payment.token);

  await assert.rejects(
    () => deps.initPayment.execute({ ...INIT_REQUEST, eventSeatIds: ['seat-3'] }),
    ProviderUnavailableError,
  );
  assert.strictEqual((await deps.paymentRepository.findById(payment.id)).status, 'AUTHORIZED');
});

test('a captured payment cannot be replaced (409)', async () => {
  const deps = setupInit();
  const { payment } = await deps.initPayment.execute(INIT_REQUEST);
  await authorizeToken(deps, payment.token);
  await deps.capturePayment.execute({
    paymentId: payment.id,
    idempotencyKey: 'capture-1',
  });

  await assert.rejects(
    () => deps.initPayment.execute({ ...INIT_REQUEST, eventSeatIds: ['seat-3'] }),
    InvalidPaymentTransitionError,
  );
  assert.strictEqual(deps.paymentProvider.calls.voidAuthorization, 0);
});

test('a deadline that has already passed issues nothing (SESSION_EXPIRED)', async () => {
  const { initPayment, paymentRepository } = setupInit();

  await assert.rejects(
    () => initPayment.execute({ ...INIT_REQUEST, expiresAt: '2020-01-01T00:00:00.000Z' }),
    SessionExpiredError,
  );
  assert.strictEqual(await paymentRepository.findBySessionId(PURCHASE_ID), null);
});

test('an expired token is not returned again: it is voided and a new one is issued', async () => {
  const deps = setup();
  const before = new InitPaymentUseCase({ ...deps, clock: () => new Date('2029-12-31T23:00:00Z') });
  const first = await before.execute(INIT_REQUEST);

  // Booking would not extend the deadline (C1); this only shows the old token is never reused.
  const after = new InitPaymentUseCase({ ...deps, clock: () => new Date('2030-01-01T00:00:00Z') });
  const second = await after.execute({ ...INIT_REQUEST, expiresAt: '2030-01-01T00:10:00.000Z' });

  assert.strictEqual(second.created, true);
  assert.notStrictEqual(second.payment.token, first.payment.token);
  assert.strictEqual((await deps.paymentRepository.findById(first.payment.id)).status, 'VOID');
});
