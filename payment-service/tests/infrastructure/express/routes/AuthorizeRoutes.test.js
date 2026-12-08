const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { buildApp } = require('../../../../src/infrastructure/express/App');
const {
  InMemoryPaymentRepository,
} = require('../../../../src/adapters/repositories/InMemoryPaymentRepository');
const {
  InMemoryIdempotencyStore,
} = require('../../../../src/adapters/repositories/InMemoryIdempotencyStore');
const { FakePaymentProvider } = require('../../../../src/adapters/providers/FakePaymentProvider');

const JWT_SECRET = 'test-secret';
const PURCHASE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
const FRONT_ORIGIN = 'https://tickets.example.com';

const GOOD_CARD = { number: '4242424242424242', expiry: '12/30', cvv: '123' };
const DECLINE_CARD = { number: '4000000000000002', expiry: '12/30', cvv: '123' };

let paymentRepository;
let server;
let baseUrl;
let keySeq = 0;

// The purchase flow carries no JWT (issue #40): Booking calls /init and capture inside
// the tailnet with no credential, and the Front calls /authorize with only the token.
function request(path, { method = 'GET', body, key, headers = {} } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { 'Idempotency-Key': key } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// The payment token of a purchase session, as Booking gets it from POST /init.
async function initToken(purchaseId = PURCHASE_ID) {
  const response = await request('/init', {
    method: 'POST',
    body: {
      purchaseId,
      expiresAt: '2030-01-01T00:00:00.000Z',
      eventSeatIds: ['seat-1'],
      amount: 150000,
      currency: 'MXN',
    },
    key: `init-${++keySeq}`,
  });
  assert.strictEqual(response.status, 201);
  return (await response.json()).token;
}

function authorize(token, cardDetails = GOOD_CARD, key, options = {}) {
  return request('/authorize', {
    method: 'PATCH',
    body: { token, cardDetails },
    key,
    ...options,
  });
}

function startApp(options = {}) {
  paymentRepository = new InMemoryPaymentRepository();
  const app = buildApp({
    paymentRepository,
    paymentProvider: new FakePaymentProvider(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    jwtConfig: { secret: JWT_SECRET },
    corsOptions: { allowedOrigins: [FRONT_ORIGIN] },
    ...options,
  });
  server = app.listen(0);
  baseUrl = `http://localhost:${server.address().port}`;
}

beforeEach(() => startApp());

afterEach(() => {
  server.close();
});

test('authorize OK: the /init token authorizes without a JWT (200)', async () => {
  const token = await initToken();

  const response = await authorize(token, GOOD_CARD, 'authorize-ok');

  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(await response.json(), { token, status: 'AUTHORIZED' });
  assert.strictEqual((await paymentRepository.findByToken(token)).status, 'AUTHORIZED');
});

test('authorize OK: an already AUTHORIZED payment answers 200 again', async () => {
  const token = await initToken();
  await authorize(token, GOOD_CARD, 'authorize-first');

  const response = await authorize(token, GOOD_CARD, 'authorize-again');

  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(await response.json(), { token, status: 'AUTHORIZED' });
});

test('decline: a declined card keeps the token and it authorizes with another card', async () => {
  const token = await initToken();

  const declined = await authorize(token, DECLINE_CARD, 'authorize-decline-1');
  assert.strictEqual(declined.status, 400);
  assert.deepStrictEqual(await declined.json(), { token, status: 'DECLINED' });

  const retried = await authorize(token, GOOD_CARD, 'authorize-retry-1');
  assert.strictEqual(retried.status, 200);
  assert.deepStrictEqual(await retried.json(), { token, status: 'AUTHORIZED' });
});

test('limit: the third decline voids the token (429), and it stays VOID', async () => {
  const token = await initToken();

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

  const payment = await paymentRepository.findByToken(token);
  const capture = await request(`/payments/${payment.id}/capture`, {
    method: 'POST',
    key: 'capture-void',
  });
  assert.strictEqual(capture.status, 409);
  assert.strictEqual((await capture.json()).error.code, 'INVALID_PAYMENT_TRANSITION');
});

test('a VOID token does not block a new token for the purchase session', async () => {
  const token = await initToken();
  for (const [index] of [1, 2, 3].entries()) {
    await authorize(token, DECLINE_CARD, `authorize-unblock-${index}`);
  }

  const next = await initToken();

  assert.notStrictEqual(next, token);
  const response = await authorize(next, GOOD_CARD, 'authorize-after-void');
  assert.strictEqual(response.status, 200);
});

test('idempotency: the same key replays the decline without counting it again', async () => {
  const token = await initToken();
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
  const token = await initToken();

  const response = await request('/authorize', {
    method: 'PATCH',
    body: { token, cardDetails: GOOD_CARD },
  });

  assert.strictEqual(response.status, 400);
  assert.strictEqual((await response.json()).error.code, 'IDEMPOTENCY_KEY_REQUIRED');
});

test('invalid bodies are a 400, including raw card data outside cardDetails', async () => {
  const token = await initToken();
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

test('only an issued token authorizes: unknown tokens and payment ids are a 404', async () => {
  const token = await initToken();
  const payment = await paymentRepository.findByToken(token);

  for (const [index, guess] of [
    'pay_tok_unknownunknownunknownunknownunknownunkn',
    `pay_tok_${payment.id}`,
    payment.id,
  ].entries()) {
    const response = await authorize(guess, GOOD_CARD, `authorize-guess-${index}`);
    assert.strictEqual(response.status, 404, guess);
    assert.strictEqual((await response.json()).error.code, 'PAYMENT_NOT_FOUND');
  }
  assert.strictEqual((await paymentRepository.findById(payment.id)).authorizeAttempts, 0);
});

test('CORS: the Front origin gets a preflight answer and the CORS headers', async () => {
  const preflight = await fetch(`${baseUrl}/authorize`, {
    method: 'OPTIONS',
    headers: {
      Origin: FRONT_ORIGIN,
      'Access-Control-Request-Method': 'PATCH',
      'Access-Control-Request-Headers': 'content-type, idempotency-key',
    },
  });
  assert.strictEqual(preflight.status, 204);
  assert.strictEqual(preflight.headers.get('access-control-allow-origin'), FRONT_ORIGIN);
  assert.strictEqual(preflight.headers.get('access-control-allow-methods'), 'PATCH');
  assert.match(preflight.headers.get('access-control-allow-headers'), /Idempotency-Key/);
  assert.match(preflight.headers.get('vary'), /Origin/);

  const token = await initToken();
  const response = await authorize(token, GOOD_CARD, 'authorize-cors', {
    headers: { Origin: FRONT_ORIGIN },
  });
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get('access-control-allow-origin'), FRONT_ORIGIN);
  assert.match(response.headers.get('access-control-expose-headers'), /Idempotent-Replayed/);
});

test('CORS: an origin outside the allowlist gets no CORS headers', async () => {
  const preflight = await fetch(`${baseUrl}/authorize`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'PATCH' },
  });
  assert.strictEqual(preflight.headers.get('access-control-allow-origin'), null);

  // Only /authorize is called from the browser: /init never answers CORS.
  const init = await fetch(`${baseUrl}/init`, {
    method: 'OPTIONS',
    headers: { Origin: FRONT_ORIGIN, 'Access-Control-Request-Method': 'POST' },
  });
  assert.strictEqual(init.headers.get('access-control-allow-origin'), null);
});

test('/authorize is rate limited per client', async () => {
  server.close();
  startApp({ rateLimitOptions: { max: 1 } });

  const first = await authorize('pay_tok_unknown', GOOD_CARD, 'authorize-rate-1');
  const second = await authorize('pay_tok_unknown', GOOD_CARD, 'authorize-rate-2', {
    headers: { Origin: FRONT_ORIGIN },
  });

  assert.strictEqual(first.status, 404);
  assert.strictEqual(second.status, 429);
  assert.strictEqual((await second.json()).error.code, 'RATE_LIMIT_EXCEEDED');
  assert.strictEqual(second.headers.get('access-control-allow-origin'), FRONT_ORIGIN);
});
