const { PaymentStatus, canTransition } = require('../domain/PaymentStatus');

// REFUNDED and VOID are terminal: a late webhook must never move a payment out of them.
// FAILED is not: a declined token can be retried through PATCH /authorize, and when
// that retry is asynchronous (3-D Secure) its result arrives here as FAILED → AUTHORIZED.
// Which transitions out of FAILED are valid is decided by canTransition below.
const TERMINAL_STATUSES = new Set([PaymentStatus.REFUNDED, PaymentStatus.VOID]);

/**
 * Applies a provider webhook to the Payment it refers to.
 *
 * - Events are deduplicated by provider event id, so a retried delivery is a no-op.
 * - The payment is resolved through the provider reference recorded in its transactions.
 * - Out-of-order events never roll back a terminal state nor apply an invalid
 *   transition: they are acknowledged (2xx) and ignored.
 */
const NOOP_METRICS = {
  paymentTransitioned() {},
  paymentAmountRecorded() {},
  paymentDeclined() {},
  webhookProcessed() {},
};

class HandleProviderWebhookUseCase {
  #paymentRepository;
  #processedEventStore;
  #paymentMetrics;

  constructor({ paymentRepository, processedEventStore, paymentMetrics = NOOP_METRICS }) {
    this.#paymentRepository = paymentRepository;
    this.#processedEventStore = processedEventStore;
    this.#paymentMetrics = paymentMetrics;
  }

  async execute({ eventId, type, providerReference, status, declineReason }) {
    const payment = await this.#paymentRepository.findByProviderReference(providerReference);
    if (!payment) {
      this.#paymentMetrics.webhookProcessed({
        type,
        outcome: 'ignored',
        reason: 'payment_not_found',
      });
      return { outcome: 'ignored', reason: 'payment_not_found' };
    }

    const firstDelivery = await this.#processedEventStore.register(eventId, { type });
    if (!firstDelivery) {
      this.#paymentMetrics.webhookProcessed({ type, outcome: 'duplicate' });
      return { outcome: 'duplicate' };
    }

    if (TERMINAL_STATUSES.has(payment.status)) {
      this.#paymentMetrics.webhookProcessed({
        type,
        outcome: 'ignored',
        reason: 'terminal_status',
      });
      return { outcome: 'ignored', reason: 'terminal_status' };
    }
    if (!status || payment.status === status) {
      this.#paymentMetrics.webhookProcessed({ type, outcome: 'ignored', reason: 'no_transition' });
      return { outcome: 'ignored', reason: 'no_transition' };
    }
    if (!canTransition(payment.status, status)) {
      this.#paymentMetrics.webhookProcessed({
        type,
        outcome: 'ignored',
        reason: 'invalid_transition',
      });
      return { outcome: 'ignored', reason: 'invalid_transition' };
    }

    const previousStatus = payment.status;
    switch (status) {
      case PaymentStatus.AUTHORIZED:
        payment.authorize(providerReference);
        break;
      case PaymentStatus.CAPTURED:
        payment.capture(providerReference);
        break;
      case PaymentStatus.FAILED:
        payment.fail(declineReason, providerReference);
        break;
      case PaymentStatus.REFUNDED:
        payment.refund(providerReference);
        break;
      default:
        this.#paymentMetrics.webhookProcessed({
          type,
          outcome: 'ignored',
          reason: 'unsupported_status',
        });
        return { outcome: 'ignored', reason: 'unsupported_status' };
    }

    const saved = await this.#paymentRepository.save(payment);

    this.#paymentMetrics.webhookProcessed({ type, outcome: 'applied' });
    this.#paymentMetrics.paymentTransitioned({
      from: previousStatus,
      to: saved.status,
      trigger: 'webhook',
    });
    if (saved.status === PaymentStatus.CAPTURED || saved.status === PaymentStatus.REFUNDED) {
      this.#paymentMetrics.paymentAmountRecorded({
        amountMinor: saved.amount,
        currency: saved.currency,
        status: saved.status,
      });
    }
    if (saved.status === PaymentStatus.FAILED) {
      this.#paymentMetrics.paymentDeclined({ reason: declineReason });
    }

    return { outcome: 'applied', payment: saved };
  }
}

module.exports = { HandleProviderWebhookUseCase, TERMINAL_STATUSES };
