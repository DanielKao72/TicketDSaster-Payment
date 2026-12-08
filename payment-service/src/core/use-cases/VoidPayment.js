const { PaymentStatus } = require('../domain/PaymentStatus');
const { ProviderUnavailableError } = require('../domain/DomainErrors');

// Voids a payment's token and persists it. An AUTHORIZED payment holds the buyer's
// funds, so the provider releases that hold first; if it cannot, nothing changes and
// ProviderUnavailableError (502) is thrown so the caller can retry. CAPTURED and
// REFUNDED throw InvalidPaymentTransitionError (409) before anything changes. A VOID
// payment is returned as it is.
//
// Shared by POST /init (a new token replaces this one) and the expiry sweep (the
// purchase session ended, C6).
async function voidPayment({
  payment,
  paymentRepository,
  paymentProvider,
  paymentMetrics,
  trigger,
}) {
  if (payment.isVoid) return payment;
  payment.assertCanTransitionTo(PaymentStatus.VOID);
  const previousStatus = payment.status;

  if (payment.status === PaymentStatus.AUTHORIZED) {
    const result = await paymentProvider.voidAuthorization({
      paymentId: payment.id,
      providerReference: payment.chargeReference,
      // One release per payment: a retry reuses it and never voids twice.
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

  const saved = await paymentRepository.save(payment);
  paymentMetrics.paymentTransitioned({ from: previousStatus, to: PaymentStatus.VOID, trigger });
  return saved;
}

module.exports = { voidPayment };
