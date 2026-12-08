const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const { buildApp } = require('../../../../src/infrastructure/express/App');
const {
  InMemoryPaymentRepository,
} = require('../../../../src/adapters/repositories/InMemoryPaymentRepository');
const {
  InMemoryIdempotencyStore,
} = require('../../../../src/adapters/repositories/InMemoryIdempotencyStore');
const { FakePaymentProvider } = require('../../../../src/adapters/providers/FakePaymentProvider');

const JWT_SECRET = 'test-secret';
const FAN_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_FAN_ID = '00000000-0000-4000-8000-000000000002';
const SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
const GOOD_CARD = { number: '4242424242424242', expiry: '12/30', cvv: '123' };
const DECLINE_CARD = { number: '4000000000000002', expiry: '12/30', cvv: '123' };

let server;
let baseUrl;
let paymentProvider;

function tokenFor(sub = FAN_ID, role = 'Fan', options = { expiresIn: '5m' }) {
  return jwt.sign({ sub, role }, JWT_SECRET, options);
}

function request(path, { method = 'GET', body, key, token = tokenFor(), headers = {} } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function initAndAuthorize({ card = GOOD_CARD } = {}) {
  const initRes = await request('/init', {
    method: 'POST',
    key: `init-${Math.random()}`,
    body: {
      purchaseId: SESSION_ID,
      expiresAt: '2030-01-01T00:00:00Z',
      eventSeatIds: ['seat-1'],
      amount: 150000,
      currency: 'MXN',
    },
  });
  const { token } = await initRes.json();
  if (card) {
    await request('/authorize', {
      method: 'PATCH',
      key: `auth-${Math.random()}`,
      body: { token, cardDetails: card },
    });
  }
  return token;
}

beforeEach(async () => {
  paymentProvider = new FakePaymentProvider();
  const app = buildApp({
    paymentRepository: new InMemoryPaymentRepository(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    paymentProvider,
    jwtConfig: { secret: JWT_SECRET },
  });
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('PATCH /capture captures an AUTHORIZED token and returns 200 { status: "CAPTURED" }', async () => {
  const token = await initAndAuthorize();

  const res = await request('/capture', {
    method: 'PATCH',
    body: { token },
  });

  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { status: 'CAPTURED' });
});

test('PATCH /capture is idempotent when called again with an already CAPTURED token', async () => {
  const token = await initAndAuthorize();

  const first = await request('/capture', { method: 'PATCH', body: { token } });
  assert.strictEqual(first.status, 200);

  let providerCalled = false;
  paymentProvider.capture = async () => {
    providerCalled = true;
    return { status: 'CAPTURED', providerReference: 'unexpected' };
  };

  const second = await request('/capture', { method: 'PATCH', body: { token } });
  assert.strictEqual(second.status, 200);
  assert.deepStrictEqual(await second.json(), { status: 'CAPTURED' });
  assert.strictEqual(providerCalled, false);
});

test('PATCH /capture returns 409 when token is INITIALIZED or declined', async () => {
  const initToken = await initAndAuthorize({ card: null });
  const resInit = await request('/capture', { method: 'PATCH', body: { token: initToken } });
  assert.strictEqual(resInit.status, 409);

  const declinedToken = await initAndAuthorize({ card: DECLINE_CARD });
  const resDeclined = await request('/capture', {
    method: 'PATCH',
    body: { token: declinedToken },
  });
  assert.strictEqual(resDeclined.status, 409);
});

test('PATCH /capture returns 404 for unknown or malformed token', async () => {
  const res = await request('/capture', {
    method: 'PATCH',
    body: { token: 'pay_tok_00000000-0000-4000-8000-000000000099' },
  });
  assert.strictEqual(res.status, 404);
});

test('PATCH /capture returns 403 for another user token and 400 for invalid body', async () => {
  const token = await initAndAuthorize();

  const forbidden = await request('/capture', {
    method: 'PATCH',
    token: tokenFor(OTHER_FAN_ID),
    body: { token },
  });
  assert.strictEqual(forbidden.status, 403);

  const badBody = await request('/capture', {
    method: 'PATCH',
    body: { token, extra: true },
  });
  assert.strictEqual(badBody.status, 400);
});
