const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { buildApp } = require('../../../../src/infrastructure/express/App');
const {
  InMemoryPaymentRepository,
} = require('../../../../src/adapters/repositories/InMemoryPaymentRepository');
const {
  InMemoryIdempotencyStore,
} = require('../../../../src/adapters/repositories/InMemoryIdempotencyStore');
const { FakePaymentProvider } = require('../../../../src/adapters/providers/FakePaymentProvider');
const { Payment } = require('../../../../src/core/domain/Payment');

const JWT_SECRET = 'test-secret';
const EXPIRES_AT = '2030-01-01T00:00:00.000Z';
const GOOD_CARD = { number: '4242424242424242', expiry: '12/30', cvv: '123' };

let paymentRepository;
let server;
let baseUrl;
let keySeq = 0;

// Booking calls /init without any credential and the Front calls /authorize with only
// the payment token (issue #40): no request carries a JWT.
function request(path, { method = 'POST', body, key = `key-${++keySeq}` } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function initBody(overrides = {}) {
  return {
    purchaseId: randomUUID(),
    expiresAt: EXPIRES_AT,
    eventSeatIds: ['seat-1', 'seat-2'],
    amount: 150000,
    currency: 'MXN',
    ...overrides,
  };
}

async function postInit(body, options) {
  const res = await request('/init', { body, ...options });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  paymentRepository = new InMemoryPaymentRepository();
  const app = buildApp({
    paymentRepository,
    paymentProvider: new FakePaymentProvider(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    jwtConfig: { secret: JWT_SECRET },
  });
  server = app.listen(0);
  baseUrl = `http://localhost:${server.address().port}`;
});

afterEach(() => {
  server.close();
});

test('creates an INITIALIZED payment token without a JWT, for an anonymous buyer (201)', async () => {
  const body = initBody();

  const res = await postInit(body);

  assert.equal(res.status, 201);
  assert.match(res.body.token, /^pay_tok_[A-Za-z0-9_-]{43}$/);
  assert.equal(res.body.expiresAt, EXPIRES_AT);
  const saved = await paymentRepository.findBySessionId(body.purchaseId);
  assert.equal(saved.status, 'INITIALIZED');
  assert.equal(saved.userId, null);
  assert.equal(res.body.token, saved.token);
  assert.equal(res.body.paymentId, saved.id);
});

test('returns the same token (200) for the same purchaseId and seats in any order', async () => {
  const body = initBody();
  const first = await postInit(body);

  const second = await postInit({ ...body, eventSeatIds: ['seat-2', 'seat-1'] });

  assert.equal(second.status, 200);
  assert.equal(second.body.token, first.body.token);
  assert.equal(second.body.expiresAt, EXPIRES_AT);
});

test('voids the previous token and issues a new one when the seats change', async () => {
  const body = initBody({ eventSeatIds: ['seat-1'] });
  const first = await postInit(body);
  const firstPayment = await paymentRepository.findBySessionId(body.purchaseId);

  const second = await postInit({ ...body, eventSeatIds: ['seat-1', 'seat-2'] });

  assert.equal(second.status, 201);
  assert.notEqual(second.body.token, first.body.token);
  assert.equal((await paymentRepository.findById(firstPayment.id)).status, 'VOID');
});

test('the token authorizes with PATCH /authorize, and a seat change releases that hold', async () => {
  const body = initBody();
  const { body: init } = await postInit(body);

  const authorized = await request('/authorize', {
    method: 'PATCH',
    body: { token: init.token, cardDetails: GOOD_CARD },
  });
  assert.equal(authorized.status, 200);
  assert.deepEqual(await authorized.json(), { token: init.token, status: 'AUTHORIZED' });

  const replaced = await postInit({ ...body, eventSeatIds: ['seat-3'] });

  assert.equal(replaced.status, 201);
  const old = await paymentRepository.findByToken(init.token);
  assert.equal(old.status, 'VOID');
  assert.equal(old.transactions.at(-1).type, 'VOID');
});

test('takes no Idempotency-Key: the purchaseId and seats make it idempotent', async () => {
  const body = initBody();
  const first = await postInit(body, { key: null });
  const again = await postInit(body, { key: null });

  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.body.token, first.body.token);
});

test('after the token is VOID, the same request issues a new token instead of replaying', async () => {
  const body = initBody();
  const first = await postInit(body, { key: 'init-same-key' });
  const payment = await paymentRepository.findByToken(first.body.token);
  payment.void();
  await paymentRepository.save(payment);

  // Booking may send the same Idempotency-Key it used before: it is ignored.
  const second = await postInit(body, { key: 'init-same-key' });

  assert.equal(second.status, 201);
  assert.notEqual(second.body.token, first.body.token);
});

test('rejects a deadline that has already passed (409 SESSION_EXPIRED)', async () => {
  const res = await postInit(initBody({ expiresAt: '2020-01-01T00:00:00.000Z' }));

  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'SESSION_EXPIRED');
});

test('an expired token can be neither authorized nor captured (409 SESSION_EXPIRED)', async () => {
  const { body: init } = await postInit(initBody());
  const authorized = await request('/authorize', {
    method: 'PATCH',
    body: { token: init.token, cardDetails: GOOD_CARD },
  });
  assert.equal(authorized.status, 200);

  // The session ends: move the stored deadline into the past.
  const payment = await paymentRepository.findByToken(init.token);
  await paymentRepository.save(
    Payment.fromPersistence({ ...payment.toSnapshot(), expiresAt: '2020-01-01T00:00:00.000Z' }),
  );

  const captured = await request('/capture', { method: 'PATCH', body: { token: init.token } });
  assert.equal(captured.status, 409);
  assert.equal((await captured.json()).error.code, 'SESSION_EXPIRED');
  assert.equal((await paymentRepository.findByToken(init.token)).status, 'AUTHORIZED');
});

test('rejects invalid payloads with 400, including a missing amount or currency', async () => {
  const invalid = [
    { purchaseId: 'not-a-uuid', expiresAt: 'invalid', eventSeatIds: [] },
    initBody({ amount: undefined }),
    initBody({ currency: undefined }),
    initBody({ amount: 0 }),
    initBody({ currency: 'mxn' }),
  ];
  for (const body of invalid) {
    assert.equal((await postInit(body)).status, 400, JSON.stringify(body));
  }
});

test('the whole purchase flow runs without a JWT: init → authorize → capture', async () => {
  const { body: init } = await postInit(initBody());

  const authorized = await request('/authorize', {
    method: 'PATCH',
    body: { token: init.token, cardDetails: GOOD_CARD },
  });
  assert.equal(authorized.status, 200);

  // Booking captures with the paymentId /init returned next to the token.
  const captured = await request(`/payments/${init.paymentId}/capture`);
  assert.equal(captured.status, 200);
  const body = await captured.json();
  assert.equal(body.status, 'CAPTURED');
  assert.equal(body.userId, null);

  // The Fan endpoints still require the Fan JWT.
  const read = await request(`/payments/${init.paymentId}`, { method: 'GET', key: null });
  assert.equal(read.status, 401);
});
