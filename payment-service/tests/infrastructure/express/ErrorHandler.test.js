const { test } = require('node:test');
const assert = require('node:assert');
const { errorHandler } = require('../../../src/infrastructure/express/middlewares/ErrorHandler');

function mockResponse() {
  const res = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  return res;
}

test('errorHandler: 500 sanitizes log output to comply with PCI DSS (only message, name, stack)', () => {
  const logged = [];
  const errorWithSensitiveData = new Error('Database connection explosion');
  errorWithSensitiveData.pan = '4111222233334444';
  errorWithSensitiveData.cvv = '123';
  errorWithSensitiveData.paymentMethodToken = 'tok_secret_card_token';
  errorWithSensitiveData.requestBody = { cardNumber: '4111222233334444' };

  const req = {
    body: { cardNumber: '4111222233334444' },
    log: {
      error: (context, msg) => {
        logged.push({ context, msg });
      },
    },
  };
  const res = mockResponse();

  errorHandler(errorWithSensitiveData, req, res, () => {});

  assert.strictEqual(res.statusCode, 500);
  assert.deepStrictEqual(res.body, {
    error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
  });

  assert.strictEqual(logged.length, 1);
  const loggedErr = logged[0].context.err;

  // Verify only safe error properties are logged
  assert.deepStrictEqual(Object.keys(loggedErr).sort(), ['message', 'name', 'stack']);
  assert.strictEqual(loggedErr.message, 'Database connection explosion');
  assert.strictEqual(loggedErr.name, 'Error');
  assert.strictEqual(typeof loggedErr.stack, 'string');
  assert.strictEqual(loggedErr.pan, undefined);
  assert.strictEqual(loggedErr.cvv, undefined);
  assert.strictEqual(loggedErr.paymentMethodToken, undefined);
});

test('errorHandler: a provider-rejected request is a 502 and logs only the provider answer', () => {
  const { ProviderRejectedRequestError } = require('../../../src/core/domain/DomainErrors');
  const logged = [];
  const req = {
    body: { cardDetails: { number: '4242424242424242', cvv: '123' } },
    log: { error: (context, msg) => logged.push({ context, msg }) },
  };
  const res = mockResponse();
  const err = new ProviderRejectedRequestError(undefined, {
    type: 'StripeCardError',
    message: 'Sending credit card numbers directly to the Stripe API is generally unsafe.',
    requestId: 'req_123',
  });

  errorHandler(err, req, res, () => {});

  assert.strictEqual(res.statusCode, 502);
  assert.strictEqual(res.body.error.code, 'PROVIDER_REJECTED_REQUEST');
  assert.strictEqual(logged.length, 1);
  assert.strictEqual(logged[0].context.provider.requestId, 'req_123');
  assert.doesNotMatch(JSON.stringify(logged), /4242424242424242/);
});
