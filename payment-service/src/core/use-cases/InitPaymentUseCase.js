const { Payment } = require('../domain/Payment');
const { PaymentStatus } = require('../domain/PaymentStatus');
const { PaymentAccessDeniedError, ProviderUnavailableError } = require('../domain/DomainErrors');

// Issues the payment token of a purchase session (POST /init). Booking calls it when
// the session starts, forwarding the buyer's JWT; the Front then authorizes the token
// with the buyer's card (PATCH /authorize).
//
// Idempotent per purchaseId and seats: while the token is not VOID, the same seats
// get the same token back. Different seats (or a VOID token) replace it: the previous
// payment is voided and a new token is issued. An AUTHORIZED payment holds the buyer's
// funds, so the provider releases that hold first; if it cannot, nothing changes and
// the call fails (502) so Booking can retry. A captured or refunded payment cannot be
// replaced (409).
const NOOP_METRICS = { paymentTransitioned() {} };

class InitPaymentUseCase {
  #paymentRepository;
  #paymentProvider;
  #paymentMetrics;

  constructor({ paymentRepository, paymentProvider, paymentMetrics = NOOP_METRICS }) {
    this.#paymentRepository = paymentRepository;
    this.#paymentProvider = paymentProvider;
    this.#paymentMetrics = paymentMetrics;
  }

  async execute({ userId, purchaseId, expiresAt, eventSeatIds, amount, currency }) {
    const existing = await this.#paymentRepository.findBySessionId(purchaseId);

    if (existing) {
      if (existing.userId !== userId) throw new PaymentAccessDeniedError();

      if (existing.token && !existing.isVoid && existing.hasSameSeats(eventSeatIds)) {
        return { created: false, payment: existing };
      }

      await this.#replace(existing);
    }

    const payment = Payment.init({
      userId,
      purchaseId,
      eventSeatIds,
      expiresAt,
      amount,
      currency,
    });
    return { created: true, payment: await this.#paymentRepository.save(payment) };
  }

  // Voids the payment the new token replaces. VOID needs nothing; CAPTURED and
  // REFUNDED throw InvalidPaymentTransitionError (409) before anything changes.
  async #replace(payment) {
    if (payment.isVoid) return;
    payment.assertCanTransitionTo(PaymentStatus.VOID);
    const previousStatus = payment.status;

    if (payment.status === PaymentStatus.AUTHORIZED) {
      const result = await this.#paymentProvider.voidAuthorization({
        paymentId: payment.id,
        providerReference: payment.chargeReference,
        // One release per payment: a retry of /init reuses it and never voids twice.
        idempotencyKey: `void-${payment.id}`,
      });
      if (result.status !== PaymentStatus.VOID) {
        throw new ProviderUnavailableError(
          `The provider did not release the authorization (status ${result.status})`,
        );
      }
      payment.voidAuthorization(result.providerReference);
    } else {
      payment.void();
    }

    await this.#paymentRepository.save(payment);
    this.#paymentMetrics.paymentTransitioned({
      from: previousStatus,
      to: PaymentStatus.VOID,
      trigger: 'api',
    });
  }
}

module.exports = { InitPaymentUseCase };
