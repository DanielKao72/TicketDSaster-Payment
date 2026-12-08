const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { randomUUID } = require('node:crypto');
const {
  PostgresPaymentRepository,
} = require('../../../src/adapters/repositories/PostgresPaymentRepository');
const { Payment } = require('../../../src/core/domain/Payment');
const { skip, connect } = require('../../support/PostgresTestDatabase');

// Integration tests against a real Postgres, skipped unless TEST_DATABASE_URL is set.
const integration = { skip };

let db;
let repository;

before(async () => {
  if (skip) return;

  db = await connect({ pool: { min: 0, max: 5 } });
  repository = new PostgresPaymentRepository(db);
});

// Payments and transactions can only be deleted through the retention guard (6.3).
async function deletePayment(paymentId) {
  await db.transaction(async (trx) => {
    await trx.raw("SELECT set_config('payment_store.allow_delete', 'on', true)");
    await trx('transactions').where({ payment_id: paymentId }).del();
    await trx('payments').where({ id: paymentId }).del();
  });
}

after(async () => {
  if (db) await db.destroy();
});

test(
  'findByProviderReference resolves the payment that owns the transaction',
  integration,
  async () => {
    const paymentId = randomUUID();
    const providerReference = `ch_test_${randomUUID()}`;

    await db('payments').insert({
      id: paymentId,
      session_id: randomUUID(),
      user_id: randomUUID(),
      amount: 150000,
      currency: 'MXN',
      status: 'AUTHORIZED',
    });
    await db('transactions').insert({
      payment_id: paymentId,
      type: 'CHARGE',
      status: 'SUCCEEDED',
      amount: 150000,
      provider_reference: providerReference,
    });

    try {
      const payment = await repository.findByProviderReference(providerReference);

      assert.ok(payment);
      assert.strictEqual(payment.id, paymentId);
      assert.strictEqual(payment.chargeReference, providerReference);
    } finally {
      await deletePayment(paymentId);
    }
  },
);

test('findByProviderReference resolves to null for an unknown reference', integration, async () => {
  assert.strictEqual(await repository.findByProviderReference(`ch_missing_${randomUUID()}`), null);
});

test('pendingSummary counts the PENDING payments and reports the oldest', integration, async () => {
  const before = await repository.pendingSummary();
  const paymentId = randomUUID();

  await db('payments').insert({
    id: paymentId,
    session_id: randomUUID(),
    user_id: randomUUID(),
    amount: 150000,
    currency: 'MXN',
    status: 'PENDING',
  });

  try {
    const summary = await repository.pendingSummary();

    assert.strictEqual(summary.count, before.count + 1);
    assert.ok(summary.oldestCreatedAt instanceof Date);
  } finally {
    await deletePayment(paymentId);
  }
});

test(
  'an anonymous purchase-flow payment is saved without a user and found by its token',
  integration,
  async () => {
    const saved = await repository.save(
      Payment.init({
        purchaseId: randomUUID(),
        eventSeatIds: ['seat-1'],
        expiresAt: '2026-12-07T20:00:00Z',
        amount: 150000,
        currency: 'MXN',
      }),
    );

    try {
      assert.strictEqual(saved.userId, null);
      const found = await repository.findByToken(saved.token);
      assert.strictEqual(found.id, saved.id);
      assert.strictEqual(found.userId, null);
      assert.strictEqual(await repository.findByToken(`pay_tok_${saved.id}`), null);
      assert.strictEqual(await repository.findByToken(''), null);
    } finally {
      await deletePayment(saved.id);
    }
  },
);
