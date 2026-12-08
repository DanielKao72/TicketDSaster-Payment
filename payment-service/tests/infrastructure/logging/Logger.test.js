const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const { createPinoLogger } = require('../../../src/infrastructure/logging/Logger');
const { buildApp } = require('../../../src/infrastructure/express/App');

test('request logs are single-line JSON, skip /health, and redact sensitive headers and bodies', async () => {
  const chunks = [];
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  const pinoLogger = createPinoLogger({ level: 'info', appEnv: 'test', destination });
  const app = buildApp({ pinoLogger });
  const server = app.listen(0);

  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. /health must not be logged
    await fetch(`${baseUrl}/health`);

    // 2. Request with sensitive headers and body
    const secretJwt = 'Bearer super-secret-jwt-token-12345';
    const secretSig = 't=123456,v1=super-secret-stripe-sig';
    const secretCookie = 'session=super-secret-cookie-value';
    const secretIdemp = 'idemp-secret-key-99999';
    const secretPaymentToken = 'pm_card_secret_token_do_not_log';

    await fetch(`${baseUrl}/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: secretJwt,
        'Stripe-Signature': secretSig,
        Cookie: secretCookie,
        'Idempotency-Key': secretIdemp,
      },
      body: JSON.stringify({
        sessionId: '11111111-1111-4111-8111-111111111111',
        amount: 15000,
        currency: 'MXN',
        paymentMethodToken: secretPaymentToken,
      }),
    });

    const rawOutput = chunks.join('');
    const lines = rawOutput.trim().split('\n').filter(Boolean);

    // Only the /payments request should be logged (/health is skipped)
    assert.equal(lines.length, 1);

    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.service, 'payment-service');
    assert.ok(parsed.level);
    assert.ok(parsed.time);
    assert.ok(parsed.msg);
    assert.equal(typeof parsed.duration_ms, 'number');

    // None of the sensitive values may appear anywhere in the log output
    assert.ok(!rawOutput.includes(secretJwt), 'Authorization header leaked');
    assert.ok(!rawOutput.includes(secretSig), 'Stripe-Signature header leaked');
    assert.ok(!rawOutput.includes(secretCookie), 'Cookie header leaked');
    assert.ok(!rawOutput.includes(secretIdemp), 'Idempotency-Key header leaked');
    assert.ok(!rawOutput.includes(secretPaymentToken), 'paymentMethodToken leaked');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('payment operations write one domain log line with the payment id and no card data', async () => {
  const jwt = require('jsonwebtoken');
  const {
    InMemoryPaymentRepository,
  } = require('../../../src/adapters/repositories/InMemoryPaymentRepository');
  const {
    InMemoryIdempotencyStore,
  } = require('../../../src/adapters/repositories/InMemoryIdempotencyStore');
  const { FakePaymentProvider } = require('../../../src/adapters/providers/FakePaymentProvider');
  const { PinoLogger } = require('../../../src/adapters/logging/PinoLogger');

  const chunks = [];
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const pinoLogger = createPinoLogger({ level: 'info', appEnv: 'test', destination });
  const app = buildApp({
    paymentRepository: new InMemoryPaymentRepository(),
    paymentProvider: new FakePaymentProvider(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    jwtConfig: { secret: 'test-secret' },
    pinoLogger,
    logger: new PinoLogger(pinoLogger),
    providerName: 'fake',
  });
  const server = app.listen(0);

  try {
    const secretPaymentToken = 'tok_visa_secret_do_not_log';
    const token = jwt.sign(
      { sub: '00000000-0000-4000-8000-000000000001', role: 'Fan' },
      'test-secret',
      { expiresIn: '5m' },
    );
    const res = await fetch(`http://127.0.0.1:${server.address().port}/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': 'domain-log-1',
      },
      body: JSON.stringify({
        sessionId: '22222222-2222-4222-8222-222222222222',
        amount: 15000,
        currency: 'MXN',
        paymentMethodToken: secretPaymentToken,
      }),
    });
    const payment = await res.json();
    assert.equal(res.status, 201);

    const rawOutput = chunks.join('');
    const domainLines = rawOutput
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((line) => line.paymentId);

    assert.equal(domainLines.length, 1);
    assert.equal(domainLines[0].msg, 'payment authorized');
    assert.equal(domainLines[0].level, 'info');
    assert.equal(domainLines[0].paymentId, payment.id);
    assert.equal(domainLines[0].sessionId, '22222222-2222-4222-8222-222222222222');
    assert.equal(domainLines[0].status, 'AUTHORIZED');
    assert.equal(domainLines[0].provider, 'fake');
    assert.equal(domainLines[0].amount, undefined);
    assert.ok(!rawOutput.includes(secretPaymentToken), 'paymentMethodToken leaked');

    // The access line carries the route template (once) and the final status.
    const accessLine = rawOutput
      .trim()
      .split('\n')
      .find((line) => JSON.parse(line).msg === 'request completed');
    const access = JSON.parse(accessLine);
    assert.equal(access.route, '/payments');
    assert.equal(access.status, 201);
    assert.equal(access.user_id, '00000000-0000-4000-8000-000000000001');
    assert.equal(accessLine.match(/"route":/g).length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
