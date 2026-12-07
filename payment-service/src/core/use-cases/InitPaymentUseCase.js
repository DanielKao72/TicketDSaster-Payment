const { Payment } = require('../domain/Payment');
const { PaymentStatus } = require('../domain/PaymentStatus');

class InitPaymentUseCase {
  constructor({ paymentRepository }) {
    this.paymentRepository = paymentRepository;
  }

  async execute({ purchaseId, expiresAt, eventSeatIds, amount = null, currency = null }) {
    const existing = await this.paymentRepository.findBySessionId(purchaseId);

    // Same purchaseId + same seats + not VOID -> return existing token (idempotent)
    if (existing && existing.token && !existing.isVoid && existing.hasSameSeats(eventSeatIds)) {
      return {
        created: false,
        token: existing.token,
        expiresAt: existing.expiresAt,
      };
    }

    // If an active payment exists with different seats, mark it VOID first
    if (existing && !existing.isVoid && existing.status !== PaymentStatus.FAILED) {
      existing.void();
      await this.paymentRepository.save(existing);
    }

    const payment = Payment.init({
      purchaseId,
      eventSeatIds,
      expiresAt,
      amount,
      currency,
    });
    const persisted = await this.paymentRepository.save(payment);

    return {
      created: true,
      token: persisted.token,
      expiresAt: persisted.expiresAt,
    };
  }
}

module.exports = { InitPaymentUseCase };
