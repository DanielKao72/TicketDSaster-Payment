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

async function createDeclinedPayment(sessionId = SESSION_ID, key = 'create-declined') {
  const response = await request('/payments', {
    method: 'POST',
    body: {
      sessionId,
      amount: 150000,
      currency: 'MXN',
      paymentMethodToken: 'tok_decline',
    },
    key,
  });
  assert.strictEqual(response.status, 422);
  return response.json();
}

function authorize(token, cardDetails = GOOD_CARD, key, options = {}) {
  return request('/authorize', {
    method: 'PATCH',
    body: { token, cardDetails },
    key,
    ...options,
  });
}

beforeEach(() => {
  const app = buildApp({
    paymentRepository: new InMemoryPaymentRepository(),
    paymentProvider: new FakePaymentProvider(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    jwtConfig: {
      jwksUri: 'http://localhost:4000/.well-known/jwks.json',
      issuer: 'urn:ticket-dsaster:auth',
      audience: 'urn:ticket-dsaster:payments',
      secret: JWT_SECRET,
    },
  });
  server = app.listen(0);
  baseUrl = `http://localhost:${server.address().port}`;
});

afterEach(() => {
  server.close();
});

test('authorize OK: a declined payment authorizes with another card (200)', async () => {
  const payment = await createDeclinedPayment();
  const token = `pay_tok_${payment.id}`;

  const response = await authorize(token, GOOD_CARD, 'authorize-ok');

  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(await response.json(), { token, status: 'AUTHORIZED' });

  const reloaded = await request(`/payments/${payment.id}`);
  assert.strictEqual((await reloaded.json()).status, 'AUTHORIZED');
});

test('authorize OK: a bare payment id is accepted as the token', async () => {
  const payment = await createDeclinedPayment();

  const response = await authorize(payment.id, GOOD_CARD, 'authorize-bare');

  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(await response.json(), { token: payment.id, status: 'AUTHORIZED' });
});

test('authorize OK: an already AUTHORIZED payment answers 200 again', async () => {
  const payment = await createDeclinedPayment();
  const token = `pay_tok_${payment.id}`;
  await authorize(token, GOOD_CARD, 'authorize-first');

  const response = await authorize(token, GOOD_CARD, 'authorize-again');

  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(await response.json(), { token, status: 'AUTHORIZED' });
});

test('decline: a declined card keeps the token and it authorizes with another card', async () => {
  const payment = await createDeclinedPayment();
  const token = `pay_tok_${payment.id}`;

  const declined = await authorize(token, DECLINE_CARD, 'authorize-decline-1');
  assert.strictEqual(declined.status, 400);
  assert.deepStrictEqual(await declined.json(), { token, status: 'DECLINED' });

  const retried = await authorize(token, GOOD_CARD, 'authorize-retry-1');
  assert.strictEqual(retried.status, 200);
  assert.deepStrictEqual(await retried.json(), { token, status: 'AUTHORIZED' });
});

test('limit: the third decline voids the token (429), and it stays VOID', async () => {
  const payment = await createDeclinedPayment();
  const token = `pay_tok_${payment.id}`;

  const first = await authorize(token, DECLINE_CARD, 'authorize-limit-1');
  const second = await authorize(token, DECLINE_CARD, 'authorize-limit-2');
  const third = await authorize(token, DECLINE_CARD, 'authorize-limit-3');

  assert.strictEqual(first.status, 400);
  assert.strictEqual(second.status, 400);
  assert.strictEqual(third.status, 429);
  assert.deepStrictEqual(await third.json(), { token, status: 'VOID' });

  const again = await authorize(token, GOOD_CARD, 'authorize-limit-4');
  assert.strictEqual(again.status, 429);
  assert.deepStrictEqual(await again.json(), { token, status: 'VOID' });

  const capture = await request(`/payments/${payment.id}/capture`, {
    method: 'POST',
    key: 'capture-void',
  });
  assert.strictEqual(capture.status, 409);
  assert.strictEqual((await capture.json()).error.code, 'INVALID_PAYMENT_TRANSITION');
});

test('a VOID payment does not block a new payment for the Session', async () => {
  const payment = await createDeclinedPayment();
  const token = `pay_tok_${payment.id}`;
  for (const [index] of [1, 2, 3].entries()) {
    await authorize(token, DECLINE_CARD, `authorize-unblock-${index}`);
  }

  const response = await request('/payments', {
    method: 'POST',
    body: {
      sessionId: SESSION_ID,
      amount: 150000,
      currency: 'MXN',
      paymentMethodToken: 'tok_visa',
    },
    key: 'create-after-void',
  });

  assert.strictEqual(response.status, 201);
  assert.strictEqual((await response.json()).status, 'AUTHORIZED');
});

test('idempotency: the same key replays the decline without counting it again', async () => {
  const payment = await createDeclinedPayment();
  const token = `pay_tok_${payment.id}`;
  const body = { token, cardDetails: DECLINE_CARD };

  const first = await request('/authorize', { method: 'PATCH', body, key: 'authorize-replay' });
  const replay = await request('/authorize', { method: 'PATCH', body, key: 'authorize-replay' });

  assert.strictEqual(first.status, 400);
  assert.strictEqual(replay.status, 400);
  assert.strictEqual(replay.headers.get('Idempotent-Replayed'), 'true');
  assert.deepStrictEqual(await replay.json(), await first.json());

  // The replay did not count: the second distinct attempt is still a decline,
  // and only the third distinct attempt voids the token.
  const second = await authorize(token, DECLINE_CARD, 'authorize-replay-2');
  assert.strictEqual(second.status, 400);
  const third = await authorize(token, DECLINE_CARD, 'authorize-replay-3');
  assert.strictEqual(third.status, 429);
});

test('PATCH without Idempotency-Key is a 400', async () => {
  const payment = await createDeclinedPayment();

  const response = await request('/authorize', {
    method: 'PATCH',
    body: { token: `pay_tok_${payment.id}`, cardDetails: GOOD_CARD },
  });

  assert.strictEqual(response.status, 400);
  assert.strictEqual((await response.json()).error.code, 'IDEMPOTENCY_KEY_REQUIRED');
});

test('invalid bodies are a 400, including raw card data outside cardDetails', async () => {
  const payment = await createDeclinedPayment();
  const token = `pay_tok_${payment.id}`;
  const invalid = [
    { token },
    { token, cardDetails: { number: '4242', expiry: '12/30', cvv: '123' } },
    { token, cardDetails: { number: '4242424242424242', expiry: '12/2030', cvv: '123' } },
    { token, cardDetails: { ...GOOD_CARD, cardNumber: '4242424242424242' } },
    { token, cardDetails: GOOD_CARD, extra: true },
    { cardDetails: GOOD_CARD },
  ];

  for (const [index, body] of invalid.entries()) {
    const response = await authorize(token, undefined, `authorize-invalid-${index}`, { body });
    assert.strictEqual(response.status, 400, JSON.stringify(body));
    assert.strictEqual((await response.json()).error.code, 'VALIDATION_ERROR');
  }
});

test('unknown tokens are a 404 and another user’s payment is a 403', async () => {
  const payment = await createDeclinedPayment();

  const missing = await authorize(
    'pay_tok_bbbbbbbb-bbbb-4bbb-8bbb-000000000000',
    GOOD_CARD,
    'authorize-missing',
  );
  const foreign = await authorize(`pay_tok_${payment.id}`, GOOD_CARD, 'authorize-foreign', {
    token: tokenFor(OTHER_FAN_ID),
  });

  assert.strictEqual(missing.status, 404);
  assert.strictEqual((await missing.json()).error.code, 'PAYMENT_NOT_FOUND');
  assert.strictEqual(foreign.status, 403);
});

test('missing or non-Fan tokens are a 401/403', async () => {
  const payment = await createDeclinedPayment();
  const token = `pay_tok_${payment.id}`;

  const noToken = await authorize(token, GOOD_CARD, 'authorize-no-token', { token: null });
  const organizer = await authorize(token, GOOD_CARD, 'authorize-organizer', {
    token: tokenFor(FAN_ID, 'Organizer'),
  });

  assert.strictEqual(noToken.status, 401);
  assert.strictEqual(organizer.status, 403);
});
