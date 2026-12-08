const { test } = require('node:test');
const assert = require('node:assert');
const { PAYMENT_REQUEST, setup } = require('./Fixtures');
const { CapturePaymentUseCase } = require('../../../src/core/use-cases/CapturePaymentUseCase');
const { AuthorizePaymentUseCase } = require('../../../src/core/use-cases/AuthorizePaymentUseCase');
const { Payment } = require('../../../src/core/domain/Payment');
const {
  InvalidPaymentTransitionError,
  PaymentNotFoundError,
  SessionExpiredError,
} = require('../../../src/core/domain/DomainErrors');

function setupCapture(overrides) {
  const deps = setup(overrides);
  return { ...deps, capturePayment: new CapturePaymentUseCase(deps) };
}

function capture(capturePayment, payment, overrides = {}) {
  return capturePayment.execute({
    paymentId: payment.id,
    idempotencyKey: 'capture-1',
    ...overrides,
  });
}

test('captures an AUTHORIZED payment using its charge reference', async () => {
  const requests = [];
  const { createPayment, capturePayment } = setupCapture({
    capture: async (request) => {
      requests.push(request);
      return { status: 'CAPTURED', providerReference: request.providerReference };
    },
  });
  const payment = await createPayment.execute(PAYMENT_REQUEST);

  const result = await capture(capturePayment, payment);

  assert.strictEqual(result.status, 'CAPTURED');
  assert.strictEqual(requests[0].providerReference, payment.chargeReference);
  assert.strictEqual(requests[0].idempotencyKey, 'capture-1');
});

test('a FAILED payment cannot be captured and the provider is not called', async () => {
  const { createPayment, capturePayment, paymentProvider } = setupCapture();
  const payment = await createPayment.execute({
    ...PAYMENT_REQUEST,
    paymentMethodToken: 'tok_decline',
  });

  await assert.rejects(capture(capturePayment, payment), InvalidPaymentTransitionError);
  assert.strictEqual(paymentProvider.calls.capture, 0);
});

test('a CAPTURED payment cannot be captured twice', async () => {
  const { createPayment, capturePayment, paymentProvider } = setupCapture();
  const payment = await createPayment.execute(PAYMENT_REQUEST);
  await capture(capturePayment, payment);

  await assert.rejects(
    capture(capturePayment, payment, { idempotencyKey: 'capture-2' }),
    InvalidPaymentTransitionError,
  );
  assert.strictEqual(paymentProvider.calls.capture, 1);
});

test('a declined capture fails the payment', async () => {
  const { createPayment, capturePayment } = setupCapture({
    capture: async () => ({
      status: 'FAILED',
      providerReference: 'ch_1',
      declineReason: 'expired_authorization',
    }),
  });
  const payment = await createPayment.execute(PAYMENT_REQUEST);

  const result = await capture(capturePayment, payment);

  assert.strictEqual(result.status, 'FAILED');
  assert.strictEqual(result.declineReason, 'expired_authorization');
});

test('Booking captures without a user (anonymous buyer); unknown payments are not found', async () => {
  const { createPayment, capturePayment } = setupCapture();
  const payment = await createPayment.execute(PAYMENT_REQUEST);

  // Issue #40: no owner check, the route is internal (tailnet only).
  const captured = await capture(capturePayment, payment);
  assert.strictEqual(captured.status, 'CAPTURED');
  await assert.rejects(capture(capturePayment, { id: 'missing' }), PaymentNotFoundError);
});

// A purchase session's payment, issued by POST /init and authorized by PATCH /authorize.
async function authorizedSessionPayment({ paymentRepository, paymentProvider }) {
  const payment = await paymentRepository.save(
    Payment.init({
      purchaseId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001',
      eventSeatIds: ['A1'],
      expiresAt: '2030-01-01T00:00:00Z',
      amount: 150000,
      currency: 'MXN',
    }),
  );
  const authorizePayment = new AuthorizePaymentUseCase({ paymentRepository, paymentProvider });
  const { payment: authorized } = await authorizePayment.execute({
    token: payment.token,
    cardDetails: { number: '4242424242424242', expiry: '12/30', cvv: '123' },
    idempotencyKey: 'authorize-1',
  });
  return authorized;
}

test('executeByToken captures an AUTHORIZED payment and is idempotent when already CAPTURED', async () => {
  const deps = setupCapture();
  const { capturePayment, paymentProvider } = deps;
  const payment = await authorizedSessionPayment(deps);
  assert.strictEqual(payment.status, 'AUTHORIZED');

  const first = await capturePayment.executeByToken({ token: payment.token });
  assert.strictEqual(first.payment.status, 'CAPTURED');
  assert.strictEqual(first.alreadyCaptured, false);

  let calledAgain = false;
  paymentProvider.capture = async () => {
    calledAgain = true;
    return { status: 'CAPTURED', providerReference: 'unexpected' };
  };

  const second = await capturePayment.executeByToken({ token: payment.token });
  assert.strictEqual(second.payment.status, 'CAPTURED');
  assert.strictEqual(second.alreadyCaptured, true);
  assert.strictEqual(calledAgain, false);
});

test('executeByToken rejects an unknown token and a bare or id-derived token', async () => {
  const deps = setupCapture();
  const payment = await authorizedSessionPayment(deps);

  for (const token of ['pay_tok_unknown', payment.id, `pay_tok_${payment.id}`]) {
    await assert.rejects(deps.capturePayment.executeByToken({ token }), PaymentNotFoundError);
  }
});

test('an AUTHORIZED payment is never captured after its session expired (C6)', async () => {
  const deps = setupCapture();
  const payment = await authorizedSessionPayment(deps);
  const afterDeadline = new CapturePaymentUseCase({
    ...deps,
    clock: () => new Date('2030-01-01T00:00:00Z'),
  });

  await assert.rejects(afterDeadline.executeByToken({ token: payment.token }), SessionExpiredError);
  await assert.rejects(capture(afterDeadline, payment), SessionExpiredError);

  assert.strictEqual(deps.paymentProvider.calls.capture, 0);
  assert.strictEqual((await deps.paymentRepository.findById(payment.id)).status, 'AUTHORIZED');
});

test('a token captured before the deadline still answers CAPTURED after it (retry)', async () => {
  const deps = setupCapture();
  const payment = await authorizedSessionPayment(deps);
  await deps.capturePayment.executeByToken({ token: payment.token });
  const afterDeadline = new CapturePaymentUseCase({
    ...deps,
    clock: () => new Date('2030-01-01T00:00:00Z'),
  });

  const retry = await afterDeadline.executeByToken({ token: payment.token });

  assert.strictEqual(retry.alreadyCaptured, true);
  assert.strictEqual(retry.payment.status, 'CAPTURED');
});
