const { NotImplementedError, ensurePortImplementation } = require('../Port');

// Outbound port: the external payment provider (Anti-Corruption Layer).
// Adapters live in src/adapters/providers/, one per provider, and extend this class.
// They translate the provider's statuses and errors into a ProviderResult; nothing
// provider-specific may cross this boundary.
//
// ProviderResult: { status, providerReference, declineReason?, nextAction? }
//   status: 'AUTHORIZED' | 'CAPTURED' | 'REFUNDED' | 'VOID' | 'FAILED' | 'PENDING'
//           (VOID: the authorization hold was released without capturing)
//           (PENDING means the result arrives later by webhook)
//   declineReason: only when status is FAILED
//   nextAction: only when status is PENDING and the customer must act first
//               (e.g. 3-D Secure): { type, clientSecret }
//
// Amounts are integers in minor units. The idempotencyKey is reused on every retry of
// the same request. paymentMethodToken comes from the provider; never raw card data.
// cardDetails is the buyer's card as sent by the Front (PATCH /authorize): each
// adapter serializes it into a provider token without storing or logging it.
class PaymentProvider {
  constructor() {
    ensurePortImplementation(this, PaymentProvider);
  }

  // ({ paymentId, amount, currency, paymentMethodToken?, cardDetails?, idempotencyKey }) => ProviderResult
  async authorize(request) {
    throw new NotImplementedError('PaymentProvider.authorize');
  }

  // ({ paymentId, providerReference, amount, idempotencyKey }) => ProviderResult
  async capture(request) {
    throw new NotImplementedError('PaymentProvider.capture');
  }

  // ({ paymentId, providerReference, amount, idempotencyKey }) => ProviderResult
  async refund(request) {
    throw new NotImplementedError('PaymentProvider.refund');
  }

  // Releases an authorization hold without capturing it (POST /init replaced an
  // AUTHORIZED token). providerReference is the authorized charge (payment.chargeReference).
  // ({ paymentId, providerReference, idempotencyKey }) => ProviderResult
  async voidAuthorization(request) {
    throw new NotImplementedError('PaymentProvider.voidAuthorization');
  }

  // (rawBody: string | Buffer, signature: string) => boolean
  verifyWebhookSignature(rawBody, signature) {
    throw new NotImplementedError('PaymentProvider.verifyWebhookSignature');
  }
}

module.exports = { PaymentProvider };
