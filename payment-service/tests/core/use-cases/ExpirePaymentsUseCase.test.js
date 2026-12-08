const { test } = require('node:test');
const assert = require('node:assert');
const { randomUUID } = require('node:crypto');
const { setup } = require('./Fixtures');
const { ExpirePaymentsUseCase } = require('../../../src/core/use-cases/ExpirePaymentsUseCase');
const { AuthorizePaymentUseCase } = require('../../../src/core/use-cases/AuthorizePaymentUseCase');
const { Payment } = require('../../../src/core/domain/Payment');
const { ProviderUnavailableError } = require('../../../src/core/domain/DomainErrors');

const DEADLINE = '2026-12-07T10:10:00.000Z';
const GRACE_MS = 2 * 60 * 1000;
const GOOD_CARD = { number: '4242424242424242', expiry: '12/30', cvv: '123' };
const DECLINE_CARD = { number: '4000000000000002', expiry: '12/30', cvv: '123' };

function setupSweep(overrides, now = new Date('2026-12-07T10:13:00Z')) {
  const deps = setup(overrides);
  const transitions = [];
  return {
    ...deps,
    transitions,
    expirePayments: new ExpirePaymentsUseCase({
      ...deps,
      paymentMetrics: { paymentTransitioned: (t) => transitions.push(t) },
      clock: () => now,
      graceMs: GRACE_MS,
    }),
  };
}

async function sessionPayment({ paymentRepository }, expiresAt = DEADLINE) {
  return paymentRepository.save(
    Payment.init({
      purchaseId: randomUUID(),
      eventSeatIds: ['A1'],
      expiresAt,
      amount: 150000,
      currency: 'MXN',
    }),
  );
}

async function authorized(deps, payment, cardDetails = GOOD_CARD) {
  const authorizePayment = new AuthorizePaymentUseCase({
    ...deps,
    clock: () => new Date('2026-12-07T10:05:00Z'),
  });
  return (
    await authorizePayment.execute({
      token: payment.token,
      cardDetails,
      idempotencyKey: randomUUID(),
    })
  ).payment;
}

test('voids an expired INITIALIZED or declined token without calling the provider', async () => {
  const deps = setupSweep();
  const fresh = await sessionPayment(deps);
  const declined = await authorized(deps, await sessionPayment(deps), DECLINE_CARD);
  assert.strictEqual(declined.status, 'FAILED');

  const { voided, failed } = await deps.expirePayments.execute();

  assert.deepStrictEqual(voided.sort(), [fresh.id, declined.id].sort());
  assert.deepStrictEqual(failed, []);
  assert.strictEqual(deps.paymentProvider.calls.voidAuthorization, 0);
  for (const id of voided) {
    assert.strictEqual((await deps.paymentRepository.findById(id)).status, 'VOID');
  }
  assert.ok(deps.transitions.every((t) => t.to === 'VOID' && t.trigger === 'expiry'));
});

test('releases the hold of an expired AUTHORIZED payment at the provider, once', async () => {
  const deps = setupSweep();
  const payment = await authorized(deps, await sessionPayment(deps));

  await deps.expirePayments.execute();
  await deps.expirePayments.execute();

  assert.strictEqual(deps.paymentProvider.calls.voidAuthorization, 1);
  const stored = await deps.paymentRepository.findById(payment.id);
  assert.strictEqual(stored.status, 'VOID');
  assert.strictEqual(stored.transactions.at(-1).type, 'VOID');
});

test('leaves alone payments within the grace period, without a deadline, or already closed', async () => {
  const deps = setupSweep(undefined, new Date('2026-12-07T10:11:00Z'));
  const inGrace = await sessionPayment(deps);
  const live = await sessionPayment(deps, '2026-12-07T10:30:00.000Z');
  const fanPayment = await deps.createPayment.execute({
    userId: '00000000-0000-4000-8000-000000000001',
    sessionId: randomUUID(),
    amount: 1000,
    currency: 'MXN',
    paymentMethodToken: 'tok_visa',
    idempotencyKey: 'create-1',
  });

  const { voided } = await deps.expirePayments.execute();

  assert.deepStrictEqual(voided, []);
  assert.strictEqual((await deps.paymentRepository.findById(inGrace.id)).status, 'INITIALIZED');
  assert.strictEqual((await deps.paymentRepository.findById(live.id)).status, 'INITIALIZED');
  assert.strictEqual((await deps.paymentRepository.findById(fanPayment.id)).status, 'AUTHORIZED');
});

test('a hold the provider cannot release stays AUTHORIZED and the rest are still voided', async () => {
  const deps = setupSweep({
    voidAuthorization: async () => {
      throw new ProviderUnavailableError();
    },
  });
  const held = await authorized(deps, await sessionPayment(deps));
  const fresh = await sessionPayment(deps);

  const { voided, failed } = await deps.expirePayments.execute();

  assert.deepStrictEqual(voided, [fresh.id]);
  assert.strictEqual(failed.length, 1);
  assert.strictEqual(failed[0].paymentId, held.id);
  assert.ok(failed[0].error instanceof ProviderUnavailableError);
  assert.strictEqual((await deps.paymentRepository.findById(held.id)).status, 'AUTHORIZED');
});
