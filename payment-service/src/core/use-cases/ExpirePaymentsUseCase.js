const { voidPayment } = require('./VoidPayment');

const NOOP_METRICS = { paymentTransitioned() {} };

// Expiry sweep (C6, "a buyer who walks away is never charged"). Booking's session
// ends on Booking's clock and Payment is never called back (issue #41), so Payment
// closes its own side from the deadline Booking sent on POST /init: every payment
// whose session ended and that is still open becomes VOID. An AUTHORIZED one has its
// hold released at the provider first, so the buyer's funds are not kept.
//
// Only payments past the deadline by more than graceMs are swept. PATCH /authorize
// rejects an expired token before calling the provider, but a call that started just
// before the deadline may still be running: the grace lets it finish, so the sweep
// never voids a payment that is about to become AUTHORIZED (which would leave its
// hold at the provider).
//
// A payment whose void fails (provider unavailable) stays as it is and is retried on
// the next run; the others are still voided.
class ExpirePaymentsUseCase {
  #paymentRepository;
  #paymentProvider;
  #paymentMetrics;
  #clock;
  #graceMs;
  #batchSize;

  constructor({
    paymentRepository,
    paymentProvider,
    paymentMetrics = NOOP_METRICS,
    clock = () => new Date(),
    graceMs = 2 * 60 * 1000,
    batchSize = 100,
  }) {
    this.#paymentRepository = paymentRepository;
    this.#paymentProvider = paymentProvider;
    this.#paymentMetrics = paymentMetrics;
    this.#clock = clock;
    this.#graceMs = graceMs;
    this.#batchSize = batchSize;
  }

  // Resolves to { voided: [paymentId], failed: [{ paymentId, error }] }.
  async execute() {
    const before = new Date(this.#clock().getTime() - this.#graceMs);
    const expired = await this.#paymentRepository.findExpired({ before, limit: this.#batchSize });

    const voided = [];
    const failed = [];
    for (const payment of expired) {
      try {
        await voidPayment({
          payment,
          paymentRepository: this.#paymentRepository,
          paymentProvider: this.#paymentProvider,
          paymentMetrics: this.#paymentMetrics,
          trigger: 'expiry',
        });
        voided.push(payment.id);
      } catch (error) {
        failed.push({ paymentId: payment.id, error });
      }
    }
    return { voided, failed };
  }
}

module.exports = { ExpirePaymentsUseCase };
