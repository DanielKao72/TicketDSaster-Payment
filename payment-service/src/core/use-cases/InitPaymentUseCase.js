const { Payment } = require('../domain/Payment');
const { SessionExpiredError } = require('../domain/DomainErrors');
const { voidPayment } = require('./VoidPayment');

// Issues the payment token of a purchase session (POST /init). Booking calls it when
// the session starts; the buyer is anonymous, so there is no user to check (issue #40:
// the route is internal, reachable only inside the tailnet). The Front then authorizes
// the token with the buyer's card (PATCH /authorize).
//
// Idempotent per purchaseId and seats: while the token is neither VOID nor expired,
// the same seats get the same token back. Different seats, a VOID token or an expired
// one replace it: the previous payment is voided and a new token is issued. An
// AUTHORIZED payment holds the buyer's funds, so the provider releases that hold
// first; if it cannot, nothing changes and the call fails (502) so Booking can retry.
// A captured or refunded payment cannot be replaced (409).
//
// The token never outlives the session (C1): a deadline that has already passed is
// rejected (409 SESSION_EXPIRED) and nothing is issued.
const NOOP_METRICS = { paymentTransitioned() {} };

class InitPaymentUseCase {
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

  async execute({ purchaseId, expiresAt, eventSeatIds, amount, currency }) {
    const now = this.#clock();
    if (now.getTime() >= Date.parse(expiresAt)) throw new SessionExpiredError();

    const existing = await this.#paymentRepository.findBySessionId(purchaseId);

    if (existing) {
      if (
        existing.token &&
        !existing.isVoid &&
        !existing.isExpired(now) &&
        existing.hasSameSeats(eventSeatIds)
      ) {
        return { created: false, payment: existing };
      }

      await voidPayment({
        payment: existing,
        paymentRepository: this.#paymentRepository,
        paymentProvider: this.#paymentProvider,
        paymentMetrics: this.#paymentMetrics,
        trigger: 'api',
      });
    }

    const payment = Payment.init({
      purchaseId,
      eventSeatIds,
      expiresAt,
      amount,
      currency,
    });
    return { created: true, payment: await this.#paymentRepository.save(payment) };
  }
}

module.exports = { InitPaymentUseCase };
