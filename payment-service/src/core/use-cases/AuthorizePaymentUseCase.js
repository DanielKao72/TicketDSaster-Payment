const { PaymentStatus } = require('../domain/PaymentStatus');
const { TransactionType } = require('../domain/Transaction');
const {
  InvalidPaymentTransitionError,
  PaymentNotFoundError,
  ProviderUnavailableError,
} = require('../domain/DomainErrors');
const { loadOwnedPayment } = require('./LoadOwnedPayment');

// The token the Front sends (booking-payment-expectations.yml): `pay_tok_<paymentId>`,
// as POST /init issues it. A bare payment id is accepted too, for payments created
// through POST /payments.
const TOKEN_PREFIX = 'pay_tok_';
const AUTHORIZABLE_STATUSES = new Set([
  PaymentStatus.INITIALIZED,
  PaymentStatus.PENDING,
  PaymentStatus.FAILED,
]);
const NOOP_METRICS = {
  paymentTransitioned() {},
  paymentAmountRecorded() {},
  paymentDeclined() {},
};
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolvePaymentToken(token) {
  const raw = typeof token === 'string' ? token : '';
  const paymentId = raw.startsWith(TOKEN_PREFIX) ? raw.slice(TOKEN_PREFIX.length) : raw;
  if (!UUID_PATTERN.test(paymentId)) throw new PaymentNotFoundError();
  return paymentId;
}

// Authorizes a payment with the buyer's card (PATCH /authorize, issue #38, ADR-004/006).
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

  constructor({
    paymentRepository,
    paymentProvider,
    maxAttempts = 3,
    windowMs = 10 * 60 * 1000,
    paymentMetrics = NOOP_METRICS,
  }) {
    this.#paymentRepository = paymentRepository;
    this.#paymentProvider = paymentProvider;
    this.#maxAttempts = maxAttempts;
    this.#windowMs = windowMs;
    this.#paymentMetrics = paymentMetrics;
  }

  async execute({ userId, token, cardDetails, idempotencyKey, now = new Date() }) {
    const paymentId = resolvePaymentToken(token);
    const payment = await loadOwnedPayment(this.#paymentRepository, { paymentId, userId });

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

    if (saved.status === PaymentStatus.VOID) return { payment: saved, status: 'VOID' };
    if (saved.status === PaymentStatus.FAILED) return { payment: saved, status: 'DECLINED' };
    if (saved.status === PaymentStatus.PENDING) {
      return { payment: saved, status: 'PENDING', nextAction };
    }
    return { payment: saved, status: saved.status };
  }

  // A declined retry of a FAILED token stays FAILED: that is an attempt, not a
  // transition, so only a real status change is counted.
  #recordTransition(from, to) {
    if (from !== to) this.#paymentMetrics.paymentTransitioned({ from, to, trigger: 'api' });
  }
}

module.exports = { AuthorizePaymentUseCase, resolvePaymentToken };
