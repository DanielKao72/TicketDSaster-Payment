const { PaymentStatus } = require('../domain/PaymentStatus');
const { TransactionType } = require('../domain/Transaction');
const {
  InvalidPaymentTransitionError,
  PaymentNotFoundError,
  ProviderUnavailableError,
  SessionExpiredError,
} = require('../domain/DomainErrors');

const NOOP_METRICS = {
  paymentTransitioned() {},
  paymentAmountRecorded() {},
  paymentDeclined() {},
};

// Captures an AUTHORIZED payment (Booking calls it once the seats are confirmed). The
// buyer is anonymous, so there is no owner to check: the route is internal, reachable
// only inside the tailnet (issue #40).
class CapturePaymentUseCase {
  #paymentRepository;
  #paymentProvider;
  #paymentMetrics;
  #clock;

  constructor({
    paymentRepository,
    paymentProvider,
    paymentMetrics = NOOP_METRICS,
    clock = () => new Date(),
  }) {
    this.#paymentRepository = paymentRepository;
    this.#paymentProvider = paymentProvider;
    this.#paymentMetrics = paymentMetrics;
    this.#clock = clock;
  }

  async execute({ paymentId, idempotencyKey }) {
    const payment = await this.#paymentRepository.findById(paymentId);
    if (!payment) throw new PaymentNotFoundError();
    return this.#capture(payment, idempotencyKey);
  }

  // Captures by payment token (PATCH /capture, issue #39). Booking holds the token
  // from /init. Idempotent: if the payment is already CAPTURED, returns
  // { payment, alreadyCaptured: true } without calling the provider again.
  async executeByToken({ token, idempotencyKey }) {
    const payment = await this.#paymentRepository.findByToken(token);
    if (!payment) throw new PaymentNotFoundError();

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
    // A buyer who walks away is never charged (C6): after the session's deadline an
    // AUTHORIZED payment is not captured. The expiry sweep releases its hold.
    if (payment.isExpired(this.#clock())) throw new SessionExpiredError();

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
