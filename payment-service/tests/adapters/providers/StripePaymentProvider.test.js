const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { StripePaymentProvider } = require('../../../src/adapters/providers/StripePaymentProvider');
const {
  ProviderUnavailableError,
  ProviderRejectedRequestError,
} = require('../../../src/core/domain/DomainErrors');

function stripeError(type, extra = {}) {
  return Object.assign(new Error(type), { type, ...extra });
}

// Fake Stripe SDK client: records every call, so no network is needed.
function buildProvider({
  create,
  capture,
  cancel,
  refund,
  constructEvent,
  createPaymentMethod,
  testMode = false,
} = {}) {
  const calls = { create: [], capture: [], cancel: [], refund: [], createPaymentMethod: [] };
  const client = {
    paymentMethods: {
      create: async (params) => {
        calls.createPaymentMethod.push(params);
        return createPaymentMethod ? createPaymentMethod() : { id: 'pm_card_visa' };
      },
    },
    paymentIntents: {
      create: async (params, options) => {
        calls.create.push({ params, options });
        return create ? create() : { id: 'pi_1', status: 'requires_capture' };
      },
      capture: async (id, params, options) => {
        calls.capture.push({ id, params, options });
        return capture ? capture() : { id, status: 'succeeded' };
      },
      cancel: async (id, params, options) => {
        calls.cancel.push({ id, params, options });
        return cancel ? cancel() : { id, status: 'canceled' };
      },
    },
    refunds: {
      create: async (params, options) => {
        calls.refund.push({ params, options });
        return refund ? refund() : { id: 're_1', status: 'succeeded' };
      },
    },
    webhooks: { constructEvent: constructEvent ?? (() => ({})) },
  };
  return {
    provider: new StripePaymentProvider({ client, webhookSecret: 'whsec_test', testMode }),
    calls,
  };
}

const request = {
  paymentId: 'pay_1',
  amount: 5000,
  currency: 'MXN',
  paymentMethodToken: 'pm_card_visa',
  idempotencyKey: 'key-1',
};

describe('StripePaymentProvider.authorize', () => {
  test('creates a manual-capture PaymentIntent and returns AUTHORIZED', async () => {
    const { provider, calls } = buildProvider();
    const result = await provider.authorize(request);

    assert.deepEqual(result, { status: 'AUTHORIZED', providerReference: 'pi_1' });
    const { params } = calls.create[0];
    assert.equal(params.amount, 5000);
    assert.equal(params.currency, 'mxn');
    assert.equal(params.payment_method, 'pm_card_visa');
    assert.equal(params.capture_method, 'manual');
  });

  test('a declined card is a FAILED result, not an error', async () => {
    const { provider } = buildProvider({
      create: () => {
        throw stripeError('StripeCardError', {
          decline_code: 'insufficient_funds',
          payment_intent: { id: 'pi_declined' },
        });
      },
    });
    const result = await provider.authorize(request);

    assert.deepEqual(result, {
      status: 'FAILED',
      providerReference: 'pi_declined',
      declineReason: 'insufficient_funds',
    });
  });

  test('card details become a PaymentMethod; only its id reaches the intent', async () => {
    const { provider, calls } = buildProvider();
    const result = await provider.authorize({
      ...request,
      paymentMethodToken: undefined,
      cardDetails: { number: '4242424242424242', expiry: '12/30', cvv: '123' },
    });

    assert.deepEqual(result, { status: 'AUTHORIZED', providerReference: 'pi_1' });
    assert.deepEqual(calls.createPaymentMethod, [
      {
        type: 'card',
        card: { number: '4242424242424242', exp_month: 12, exp_year: 2030, cvc: '123' },
      },
    ]);
    assert.equal(calls.create[0].params.payment_method, 'pm_card_visa');
  });

  test('a card error while creating the PaymentMethod is a FAILED result', async () => {
    const { provider } = buildProvider({
      createPaymentMethod: () => {
        throw stripeError('StripeCardError', { code: 'card_declined' });
      },
    });
    const result = await provider.authorize({
      ...request,
      paymentMethodToken: undefined,
      cardDetails: { number: '4000000000000002', expiry: '12/30', cvv: '123' },
    });

    assert.strictEqual(result.status, 'FAILED');
    assert.strictEqual(result.declineReason, 'card_declined');
  });

  test('in test mode a Stripe test card goes as its test PaymentMethod, not as a number', async () => {
    const { provider, calls } = buildProvider({ testMode: true });

    const result = await provider.authorize({
      ...request,
      paymentMethodToken: undefined,
      cardDetails: { number: '4242424242424242', expiry: '12/30', cvv: '123' },
    });

    assert.equal(result.status, 'AUTHORIZED');
    assert.equal(calls.createPaymentMethod.length, 0);
    assert.equal(calls.create[0].params.payment_method, 'pm_card_visa');
  });

  test('in test mode a declining test card maps to its declining PaymentMethod', async () => {
    const { provider, calls } = buildProvider({ testMode: true });

    await provider.authorize({
      ...request,
      paymentMethodToken: undefined,
      cardDetails: { number: '4000000000000002', expiry: '12/30', cvv: '123' },
    });

    assert.equal(calls.create[0].params.payment_method, 'pm_card_chargeDeclined');
  });

  test('in test mode any other card number is still sent as card details', async () => {
    const { provider, calls } = buildProvider({ testMode: true });

    await provider.authorize({
      ...request,
      paymentMethodToken: undefined,
      cardDetails: { number: '4111111111111111', expiry: '12/30', cvv: '123' },
    });

    assert.equal(calls.createPaymentMethod.length, 1);
  });

  test('outside test mode test cards are never mapped', async () => {
    const { provider, calls } = buildProvider();

    await provider.authorize({
      ...request,
      paymentMethodToken: undefined,
      cardDetails: { number: '4242424242424242', expiry: '12/30', cvv: '123' },
    });

    assert.equal(calls.createPaymentMethod.length, 1);
  });

  test('raw card data the account may not send is a rejected request, not a decline', async () => {
    // What Stripe answers when raw card data APIs are not enabled: a StripeCardError
    // with no code and an empty decline_code.
    const { provider } = buildProvider({
      createPaymentMethod: () => {
        throw stripeError('StripeCardError', {
          code: undefined,
          decline_code: '',
          message: 'Sending credit card numbers directly to the Stripe API is generally unsafe.',
          requestId: 'req_123',
        });
      },
    });

    await assert.rejects(
      () =>
        provider.authorize({
          ...request,
          paymentMethodToken: undefined,
          cardDetails: { number: '4242424242424242', expiry: '12/30', cvv: '123' },
        }),
      (err) => {
        assert.ok(err instanceof ProviderRejectedRequestError);
        assert.ok(!(err instanceof ProviderUnavailableError), 'must not be retried');
        assert.equal(err.code, 'PROVIDER_REJECTED_REQUEST');
        assert.equal(err.providerError.requestId, 'req_123');
        assert.doesNotMatch(JSON.stringify(err.providerError), /4242424242424242/);
        return true;
      },
    );
  });

  test('a Stripe outage becomes ProviderUnavailableError', async () => {
    const { provider } = buildProvider({
      create: () => {
        throw stripeError('StripeConnectionError');
      },
    });
    await assert.rejects(() => provider.authorize(request), ProviderUnavailableError);
  });

  test('a configuration error is not disguised as an outage', async () => {
    const { provider } = buildProvider({
      create: () => {
        throw stripeError('StripeAuthenticationError');
      },
    });
    await assert.rejects(
      () => provider.authorize(request),
      (err) => err.type === 'StripeAuthenticationError',
    );
  });

  test('an unexpected status is an error', async () => {
    const { provider } = buildProvider({ create: () => ({ id: 'pi_x', status: 'canceled' }) });
    await assert.rejects(() => provider.authorize(request), /Unexpected Stripe/);
  });

  test('sends the idempotency key to Stripe, identical on every retry', async () => {
    const { provider, calls } = buildProvider();
    await provider.authorize(request);
    await provider.authorize(request);

    assert.equal(calls.create[0].options.idempotencyKey, 'key-1:authorize');
    assert.equal(calls.create[1].options.idempotencyKey, 'key-1:authorize');
  });

  test('returns PENDING with nextAction when the customer must act', async () => {
    const { provider } = buildProvider({
      create: () => ({
        id: 'pi_3ds',
        status: 'requires_action',
        client_secret: 'pi_3ds_secret_abc',
        next_action: { type: 'use_stripe_sdk' },
      }),
    });
    const result = await provider.authorize(request);

    assert.deepEqual(result, {
      status: 'PENDING',
      providerReference: 'pi_3ds',
      nextAction: { type: 'use_stripe_sdk', clientSecret: 'pi_3ds_secret_abc' },
    });
  });
});

describe('StripePaymentProvider.capture', () => {
  test('captures the PaymentIntent and returns CAPTURED', async () => {
    const { provider, calls } = buildProvider();
    const result = await provider.capture({
      paymentId: 'pay_1',
      providerReference: 'pi_1',
      amount: 5000,
      idempotencyKey: 'key-2',
    });

    assert.deepEqual(result, { status: 'CAPTURED', providerReference: 'pi_1' });
    assert.equal(calls.capture[0].id, 'pi_1');
    assert.equal(calls.capture[0].params.amount_to_capture, 5000);
  });

  test('sends the idempotency key on capture', async () => {
    const { provider, calls } = buildProvider();
    await provider.capture({ providerReference: 'pi_1', amount: 5000, idempotencyKey: 'key-2' });
    assert.equal(calls.capture[0].options.idempotencyKey, 'key-2:capture');
  });
});

const refundRequest = {
  paymentId: 'pay_1',
  providerReference: 'pi_1',
  amount: 5000,
  idempotencyKey: 'key-3',
};

describe('StripePaymentProvider.refund', () => {
  test('refunds the PaymentIntent and returns REFUNDED with the Refund id', async () => {
    const { provider, calls } = buildProvider();
    const result = await provider.refund(refundRequest);

    assert.deepEqual(result, { status: 'REFUNDED', providerReference: 're_1' });
    assert.deepEqual(calls.refund[0].params, { payment_intent: 'pi_1', amount: 5000 });
  });

  for (const status of ['pending', 'requires_action']) {
    test(`a ${status} refund is PENDING (resolved later by webhook)`, async () => {
      const { provider } = buildProvider({ refund: () => ({ id: 're_2', status }) });
      const result = await provider.refund(refundRequest);

      assert.deepEqual(result, { status: 'PENDING', providerReference: 're_2' });
    });
  }

  test('a failed refund is FAILED with the failure_reason', async () => {
    const { provider } = buildProvider({
      refund: () => ({ id: 're_3', status: 'failed', failure_reason: 'expired_or_canceled_card' }),
    });
    const result = await provider.refund(refundRequest);

    assert.deepEqual(result, {
      status: 'FAILED',
      providerReference: 're_3',
      declineReason: 'expired_or_canceled_card',
    });
  });

  test('a canceled refund is FAILED', async () => {
    const { provider } = buildProvider({ refund: () => ({ id: 're_4', status: 'canceled' }) });
    const result = await provider.refund(refundRequest);

    assert.deepEqual(result, { status: 'FAILED', providerReference: 're_4', declineReason: null });
  });

  test('a StripeCardError is a FAILED result, not an error', async () => {
    const { provider } = buildProvider({
      refund: () => {
        throw stripeError('StripeCardError', {
          code: 'charge_already_refunded',
          payment_intent: { id: 'pi_1' },
        });
      },
    });
    const result = await provider.refund(refundRequest);

    assert.deepEqual(result, {
      status: 'FAILED',
      providerReference: 'pi_1',
      declineReason: 'charge_already_refunded',
    });
  });

  test('a Stripe outage becomes ProviderUnavailableError', async () => {
    const { provider } = buildProvider({
      refund: () => {
        throw stripeError('StripeConnectionError');
      },
    });
    await assert.rejects(() => provider.refund(refundRequest), ProviderUnavailableError);
  });

  test('a Stripe 5xx becomes ProviderUnavailableError', async () => {
    const { provider } = buildProvider({
      refund: () => {
        throw stripeError('StripeInvalidRequestError', { statusCode: 503 });
      },
    });
    await assert.rejects(() => provider.refund(refundRequest), ProviderUnavailableError);
  });

  test('an unexpected Refund status is an error', async () => {
    const { provider } = buildProvider({ refund: () => ({ id: 're_x', status: 'weird' }) });
    await assert.rejects(() => provider.refund(refundRequest), /Unexpected Stripe Refund/);
  });

  test('sends the idempotency key with the :refund suffix, identical on every retry', async () => {
    const { provider, calls } = buildProvider();
    await provider.refund(refundRequest);
    await provider.refund(refundRequest);

    assert.equal(calls.refund[0].options.idempotencyKey, 'key-3:refund');
    assert.equal(calls.refund[1].options.idempotencyKey, 'key-3:refund');
  });
});

describe('StripePaymentProvider.voidAuthorization', () => {
  const voidRequest = { paymentId: 'pay_1', providerReference: 'pi_1', idempotencyKey: 'void-1' };

  test('cancels the PaymentIntent and returns VOID', async () => {
    const { provider, calls } = buildProvider();

    const result = await provider.voidAuthorization(voidRequest);

    assert.deepEqual(result, { status: 'VOID', providerReference: 'pi_1' });
    assert.equal(calls.cancel[0].id, 'pi_1');
    assert.deepEqual(calls.cancel[0].params, { cancellation_reason: 'abandoned' });
    assert.equal(calls.cancel[0].options.idempotencyKey, 'void-1:void');
  });

  test('any status other than canceled is an error', async () => {
    const { provider } = buildProvider({
      cancel: () => ({ id: 'pi_1', status: 'requires_capture' }),
    });
    await assert.rejects(() => provider.voidAuthorization(voidRequest), /after cancel/);
  });

  test('a Stripe outage is ProviderUnavailableError', async () => {
    const { provider } = buildProvider({
      cancel: () => {
        throw stripeError('StripeConnectionError');
      },
    });
    await assert.rejects(() => provider.voidAuthorization(voidRequest), ProviderUnavailableError);
  });
});

describe('StripePaymentProvider other methods', () => {
  test('verifyWebhookSignature returns true for a valid signature', () => {
    const { provider } = buildProvider();
    assert.equal(provider.verifyWebhookSignature('{}', 't=1,v1=abc'), true);
  });

  test('verifyWebhookSignature returns false when Stripe rejects the signature', () => {
    const { provider } = buildProvider({
      constructEvent: () => {
        throw new Error('bad signature');
      },
    });
    assert.equal(provider.verifyWebhookSignature('{}', 'bad'), false);
  });
});
