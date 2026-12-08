const { PaymentStatus } = require('../domain/PaymentStatus');
const { TransactionType } = require('../domain/Transaction');
const {
  InvalidPaymentTransitionError,
  PaymentNotFoundError,
  ProviderUnavailableError,
  SessionExpiredError,
} = require('../domain/DomainErrors');

const AUTHORIZABLE_STATUSES = new Set([
  PaymentStatus.INITIALIZED,
  PaymentStatus.PENDING,
  PaymentStatus.FAILED,
]);
const PAID_STATUSES = new Set([PaymentStatus.CAPTURED, PaymentStatus.REFUNDED]);
const NOOP_METRICS = {
  paymentTransitioned() {},
  paymentAmountRecorded() {},
  paymentDeclined() {},
};

// Authorizes a payment with the buyer's card (PATCH /authorize, issue #38, ADR-004/006).
//
// The buyer is anonymous and the Front calls without a JWT, so the token POST /init
// issued is the credential (issue #40): only a token that was issued resolves to a
// payment. It is random, so knowing a payment id is not enough to authorize it.
//
// The token persists across declined attempts: a decline keeps the payment retryable
// (FAILED) and counts the attempt; at the limit the token becomes VOID. Each attempt
// uses a new Idempotency-Key, and a network retry with the same key replays the
// original response through the idempotency middleware without counting again.
//
// A provider outage is not an attempt: it throws before anything is saved, so the
// count does not move and the retry runs again.
class AuthorizePaymentUseCase {
  #paymentRepository;
  #paymentProvider;
  #maxAttempts;
  #windowMs;
  #paymentMetrics;
  #clock;

  constructor({
    paymentRepository,
    paymentProvider,
    maxAttempts = 3,
    windowMs = 10 * 60 * 1000,
    paymentMetrics = NOOP_METRICS,
    clock = () => new Date(),
  }) {
    this.#paymentRepository = paymentRepository;
    this.#paymentProvider = paymentProvider;
    this.#maxAttempts = maxAttempts;
    this.#windowMs = windowMs;
    this.#paymentMetrics = paymentMetrics;
    this.#clock = clock;
  }

  async execute({ token, cardDetails, idempotencyKey, now = this.#clock() }) {
    const payment = await this.#paymentRepository.findByToken(token);
    if (!payment) throw new PaymentNotFoundError();

    // The session ended (C1, C6): the token can no longer be authorized and the
    // provider is never called. A token nobody authorized is voided right away; an
    // AUTHORIZED one keeps its status until the expiry sweep releases the hold at the
    // provider. A captured or refunded payment falls through to the checks below.
    if (payment.isExpired(now) && !PAID_STATUSES.has(payment.status)) {
      if (AUTHORIZABLE_STATUSES.has(payment.status)) {
        const previousStatus = payment.status;
        payment.void();
        await this.#paymentRepository.save(payment);
        this.#recordTransition(previousStatus, PaymentStatus.VOID);
      }
      throw new SessionExpiredError();
    }

    // Already authorized (by this or an earlier call): answer 200 again.
    if (payment.status === PaymentStatus.AUTHORIZED) {
      return { payment, status: 'AUTHORIZED', alreadyAuthorized: true };
    }
    // Already VOID: the token can no longer be authorized.
    if (payment.status === PaymentStatus.VOID) {
      return { payment, status: 'VOID' };
    }
    // INITIALIZED (a fresh /init token), PENDING (POST /payments) and FAILED (a
    // declined attempt, still retryable) can be authorized.
    if (!AUTHORIZABLE_STATUSES.has(payment.status)) {
      throw new InvalidPaymentTransitionError(payment.status, PaymentStatus.AUTHORIZED);
    }

    const previousStatus = payment.status;
    payment.recordAuthorizationAttempt({ now, windowMs: this.#windowMs });

    // Defensive: the count can only pass the limit without voiding if maxAttempts
    // was lowered after attempts were recorded. Void without calling the provider.
    if (payment.authorizeAttempts > this.#maxAttempts) {
      payment.void();
      const voided = await this.#paymentRepository.save(payment);
      this.#recordTransition(previousStatus, voided.status);
      return { payment: voided, status: 'VOID' };
    }

    const result = await this.#paymentProvider.authorize({
      paymentId: payment.id,
      amount: payment.amount,
      currency: payment.currency,
      cardDetails,
      idempotencyKey,
    });

    let nextAction;
    switch (result.status) {
      case PaymentStatus.AUTHORIZED:
        payment.authorize(result.providerReference);
        break;
      case PaymentStatus.CAPTURED:
        payment.capture(result.providerReference);
        break;
      case PaymentStatus.FAILED:
        payment.declineAuthorizationAttempt(
          result.declineReason,
          result.providerReference,
          this.#maxAttempts,
        );
        break;
      case PaymentStatus.PENDING:
        payment.awaitProviderResult(TransactionType.CHARGE, result.providerReference);
        nextAction = result.nextAction ?? null;
        break;
      default:
        throw new ProviderUnavailableError(`Unexpected provider status: ${result.status}`);
    }

    const saved = await this.#paymentRepository.save(payment);
    saved.nextAction = nextAction;

    this.#recordTransition(previousStatus, saved.status);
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

    // PENDING comes from the provider's answer, not the stored status: a declined token
    // (FAILED) retried with 3-D Secure stays FAILED until the webhook authorizes it, and
    // the Front must hear PENDING (with nextAction), not DECLINED.
    if (result.status === PaymentStatus.PENDING) {
      return { payment: saved, status: 'PENDING', nextAction };
    }
    if (saved.status === PaymentStatus.VOID) return { payment: saved, status: 'VOID' };
    if (saved.status === PaymentStatus.FAILED) return { payment: saved, status: 'DECLINED' };
    return { payment: saved, status: saved.status };
  }

  // A declined retry of a FAILED token stays FAILED: that is an attempt, not a
  // transition, so only a real status change is counted.
  #recordTransition(from, to) {
    if (from !== to) this.#paymentMetrics.paymentTransitioned({ from, to, trigger: 'api' });
  }
}

module.exports = { AuthorizePaymentUseCase };
