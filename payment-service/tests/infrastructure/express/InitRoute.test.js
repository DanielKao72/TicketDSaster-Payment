const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { buildApp } = require('../../../src/infrastructure/express/App');
const {
  InMemoryPaymentRepository,
} = require('../../../src/adapters/repositories/InMemoryPaymentRepository');
const { PaymentStatus } = require('../../../src/core/domain/PaymentStatus');

describe('POST /init', () => {
  let paymentRepository;
  let server;
  let baseUrl;

  beforeEach(async () => {
    paymentRepository = new InMemoryPaymentRepository();
    const app = buildApp({ paymentRepository, jwtConfig: { secret: 'test-secret' } });
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  async function postInit(body) {
    const res = await fetch(`${baseUrl}/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  it('creates a new INITIALIZED payment token and returns 201', async () => {
    const purchaseId = randomUUID();
    const expiresAt = '2026-12-07T20:00:00.000Z';

    const res = await postInit({ purchaseId, expiresAt, eventSeatIds: ['seat-1', 'seat-2'] });

    assert.strictEqual(res.status, 201);
    assert.match(res.body.token, /^ptok_/);
    assert.strictEqual(res.body.expiresAt, expiresAt);

    const saved = await paymentRepository.findBySessionId(purchaseId);
    assert.strictEqual(saved.status, PaymentStatus.INITIALIZED);
  });

  it('returns the same token (200) for the same purchaseId and seats regardless of order', async () => {
    const purchaseId = randomUUID();
    const expiresAt = '2026-12-07T20:00:00.000Z';

    const first = await postInit({ purchaseId, expiresAt, eventSeatIds: ['seat-1', 'seat-2'] });
    const second = await postInit({ purchaseId, expiresAt, eventSeatIds: ['seat-2', 'seat-1'] });

    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.body.token, first.body.token);
    assert.strictEqual(second.body.expiresAt, expiresAt);
  });

  it('voids the previous token and issues a new one when seats change', async () => {
    const purchaseId = randomUUID();
    const expiresAt = '2026-12-07T20:00:00.000Z';

    const first = await postInit({ purchaseId, expiresAt, eventSeatIds: ['seat-1'] });
    const firstPayment = await paymentRepository.findBySessionId(purchaseId);

    const second = await postInit({ purchaseId, expiresAt, eventSeatIds: ['seat-1', 'seat-2'] });

    assert.strictEqual(second.status, 201);
    assert.notStrictEqual(second.body.token, first.body.token);
    assert.strictEqual(second.body.expiresAt, expiresAt);

    const oldPayment = await paymentRepository.findById(firstPayment.id);
    assert.strictEqual(oldPayment.status, PaymentStatus.VOID);
  });

  it('issues a new token when the existing token is VOID', async () => {
    const purchaseId = randomUUID();
    const expiresAt = '2026-12-07T20:00:00.000Z';

    const first = await postInit({ purchaseId, expiresAt, eventSeatIds: ['seat-1'] });

    const saved = await paymentRepository.findBySessionId(purchaseId);
    saved.void();
    await paymentRepository.save(saved);

    const second = await postInit({ purchaseId, expiresAt, eventSeatIds: ['seat-1'] });

    assert.strictEqual(second.status, 201);
    assert.notStrictEqual(second.body.token, first.body.token);
    assert.strictEqual(second.body.expiresAt, expiresAt);
  });

  it('rejects invalid payloads with 400', async () => {
    const res = await postInit({
      purchaseId: 'not-a-uuid',
      expiresAt: 'invalid',
      eventSeatIds: [],
    });

    assert.strictEqual(res.status, 400);
  });
});
