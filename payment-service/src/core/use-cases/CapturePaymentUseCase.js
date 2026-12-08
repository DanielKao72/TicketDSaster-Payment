const { PaymentStatus } = require('../domain/PaymentStatus');
const { TransactionType } = require('../domain/Transaction');
const {
  InvalidPaymentTransitionError,
  ProviderUnavailableError,
} = require('../domain/DomainErrors');
const { loadOwnedPayment } = require('./LoadOwnedPayment');
const { resolvePaymentToken } = require('./ResolvePaymentToken');

const NOOP_METRICS = {
  paymentTransitioned() {},
  paymentAmountRecorded() {},
  paymentDeclined() {},
};

// Captures an AUTHORIZED payment (Booking calls it once the seats are confirmed).
class CapturePaymentUseCase {
  #paymentRepository;
  #paymentProvider;
  #paymentMetrics;

  constructor({ paymentRepository, paymentProvider, paymentMetrics = NOOP_METRICS }) {
    this.#paymentRepository = paymentRepository;
    this.#paymentProvider = paymentProvider;
    this.#paymentMetrics = paymentMetrics;
  }

  async execute({ userId, paymentId, idempotencyKey }) {
    const payment = await loadOwnedPayment(this.#paymentRepository, { paymentId, userId });
    return this.#capture(payment, idempotencyKey);
  }

  // Captures by payment token (PATCH /capture, issue #39). Idempotent: if the
  // payment is already CAPTURED, returns { payment, alreadyCaptured: true } without
  // calling the provider again.
  async executeByToken({ userId, token, idempotencyKey }) {
    const paymentId = resolvePaymentToken(token);
    const payment = await loadOwnedPayment(this.#paymentRepository, { paymentId, userId });

    if (payment.status === PaymentStatus.CAPTURED) {
      return { payment, alreadyCaptured: true };
    }

    const saved = await this.#capture(payment, idempotencyKey ?? `capture:${payment.id}`);
    return { payment: saved, alreadyCaptured: false };
  }

  async #capture(payment, idempotencyKey) {
    // PENDING → CAPTURED is a valid transition for one-step providers, but there is
    // no authorization to capture yet.
    if (payment.status !== PaymentStatus.AUTHORIZED) {
      throw new InvalidPaymentTransitionError(payment.status, PaymentStatus.CAPTURED);
    }

    const result = await this.#paymentProvider.capture({
      paymentId: payment.id,
      providerReference: payment.chargeReference,
      amount: payment.amount,
      idempotencyKey,
    });

    const previousStatus = payment.status;
    switch (result.status) {
      case PaymentStatus.CAPTURED:
        payment.capture(result.providerReference);
        break;
      case PaymentStatus.FAILED:
        payment.fail(result.declineReason, result.providerReference);
        break;
      case PaymentStatus.PENDING:
        payment.awaitProviderResult(TransactionType.CAPTURE, result.providerReference);
        break;
      default:
        throw new ProviderUnavailableError(`Unexpected provider status: ${result.status}`);
    }

    const saved = await this.#paymentRepository.save(payment);

    if (saved.status !== previousStatus) {
      this.#paymentMetrics.paymentTransitioned({
        from: previousStatus,
        to: saved.status,
        trigger: 'api',
      });
    }
    if (saved.status === PaymentStatus.CAPTURED) {
      this.#paymentMetrics.paymentAmountRecorded({
        amountMinor: saved.amount,
        currency: saved.currency,
        status: PaymentStatus.CAPTURED,
      });
    }
    if (result.status === PaymentStatus.FAILED) {
      this.#paymentMetrics.paymentDeclined({ reason: result.declineReason });
    }

    // Booking learns the result (including FAILED) from this use case's response.
    return saved;
  }
}

module.exports = { CapturePaymentUseCase };
