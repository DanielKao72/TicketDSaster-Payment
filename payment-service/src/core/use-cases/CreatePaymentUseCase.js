const { Payment } = require('../domain/Payment');
const { PaymentStatus } = require('../domain/PaymentStatus');
const { TransactionType } = require('../domain/Transaction');
const { PaymentAlreadyExistsError, ProviderUnavailableError } = require('../domain/DomainErrors');

// Creates the Payment of a Session and asks the provider to authorize it. A declined
// authorization is not an error: the payment is persisted as FAILED.
//
// The Session is reserved before calling the provider: the payment is saved as PENDING
// first, and the repository allows one active payment per Session atomically. Of
// several concurrent requests for the same Session (even with different
// Idempotency-Keys), only one gets past that save, so the provider authorizes once.
//
// The returned payment carries nextAction: it is only set while the customer still has
// to act (e.g. 3-D Secure) and is never persisted.
const NOOP_METRICS = {
  paymentTransitioned() {},
  paymentCreated() {},
  paymentAmountRecorded() {},
  paymentDeclined() {},
  paymentSessionConflict() {},
};

class CreatePaymentUseCase {
  #paymentRepository;
  #paymentProvider;
  #paymentMetrics;

  constructor({ paymentRepository, paymentProvider, paymentMetrics = NOOP_METRICS }) {
    this.#paymentRepository = paymentRepository;
    this.#paymentProvider = paymentProvider;
    this.#paymentMetrics = paymentMetrics;
  }

  async execute({ userId, sessionId, amount, currency, paymentMethodToken, idempotencyKey }) {
    const existing = await this.#paymentRepository.findBySessionId(sessionId);
    // FAILED and VOID payments are closed: a new payment for the Session may start
    // (a VOID token never authorizes again, so it must not block the Session).
    if (
      existing &&
      existing.status !== PaymentStatus.FAILED &&
      existing.status !== PaymentStatus.VOID
    ) {
      this.#paymentMetrics.paymentSessionConflict();
      throw new PaymentAlreadyExistsError(sessionId);
    }

    // Throws PaymentAlreadyExistsError if another request reserved the Session meanwhile.
    let payment;
    try {
      payment = await this.#paymentRepository.save(
        Payment.create({ sessionId, userId, amount, currency }),
      );
    } catch (err) {
      if (err instanceof PaymentAlreadyExistsError) {
        this.#paymentMetrics.paymentSessionConflict();
      }
      throw err;
    }

    let nextAction;
    let providerResult;
    try {
      providerResult = await this.#paymentProvider.authorize({
        paymentId: payment.id,
        amount: payment.amount,
        currency: payment.currency,
        paymentMethodToken,
        idempotencyKey,
      });
      nextAction = this.#apply(payment, providerResult);
    } catch (err) {
      // The provider is unavailable (or answered something unknown): release the
      // Session so the retry starts clean. The retry reuses the idempotencyKey, so the
      // provider never charges twice.
      await this.#paymentRepository.discardPending(payment);
      throw err;
    }

    const saved = await this.#paymentRepository.save(payment);
    saved.nextAction = nextAction;

    this.#paymentMetrics.paymentCreated({ result: saved.status, currency: saved.currency });
    if (saved.status !== PaymentStatus.PENDING) {
      this.#paymentMetrics.paymentTransitioned({
        from: PaymentStatus.PENDING,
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
    if (providerResult.status === PaymentStatus.FAILED) {
      this.#paymentMetrics.paymentDeclined({ reason: providerResult.declineReason });
    }

    return saved;
  }

  // Applies the provider's result to the payment and returns its nextAction (or null).
  #apply(payment, result) {
    switch (result.status) {
      case PaymentStatus.AUTHORIZED:
        payment.authorize(result.providerReference);
        return null;
      case PaymentStatus.CAPTURED:
        payment.capture(result.providerReference);
        return null;
      case PaymentStatus.FAILED:
        payment.fail(result.declineReason, result.providerReference);
        return null;
      case PaymentStatus.PENDING:
        payment.awaitProviderResult(TransactionType.CHARGE, result.providerReference);
        return result.nextAction ?? null;
      default:
        throw new ProviderUnavailableError(`Unexpected provider status: ${result.status}`);
    }
  }
}

module.exports = { CreatePaymentUseCase };
