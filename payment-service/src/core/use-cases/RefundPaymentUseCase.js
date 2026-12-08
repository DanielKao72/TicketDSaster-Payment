const { PaymentStatus } = require('../domain/PaymentStatus');
const { TransactionType } = require('../domain/Transaction');
const { ProviderUnavailableError } = require('../domain/DomainErrors');
const { loadOwnedPayment } = require('./LoadOwnedPayment');

const NOOP_METRICS = {
  paymentTransitioned() {},
  paymentAmountRecorded() {},
};

// Refunds the full amount of a CAPTURED payment.
class RefundPaymentUseCase {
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
    payment.assertCanTransitionTo(PaymentStatus.REFUNDED);

    const result = await this.#paymentProvider.refund({
      paymentId: payment.id,
      providerReference: payment.chargeReference,
      amount: payment.amount,
      idempotencyKey,
    });

    const previousStatus = payment.status;
    switch (result.status) {
      case PaymentStatus.REFUNDED:
        payment.refund(result.providerReference);
        break;
      case PaymentStatus.FAILED:
        payment.declineRefund(result.declineReason, result.providerReference);
        break;
      case PaymentStatus.PENDING:
        payment.awaitProviderResult(TransactionType.REFUND, result.providerReference);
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
    if (saved.status === PaymentStatus.REFUNDED) {
      this.#paymentMetrics.paymentAmountRecorded({
        amountMinor: saved.amount,
        currency: saved.currency,
        status: PaymentStatus.REFUNDED,
      });
    }

    return saved;
  }
}

module.exports = { RefundPaymentUseCase };
