const crypto = require('node:crypto');
const { PaymentProvider } = require('../../ports/outbound/PaymentProvider');
const { ProviderUnavailableError } = require('../../core/domain/DomainErrors');

// Test tokens: any other paymentMethodToken is authorized.
const DECLINE_TOKEN = 'tok_decline';
const PROVIDER_ERROR_TOKEN = 'tok_provider_error';

// Stripe's test card that is always declined. The Fake provider serializes card
// details the same way the Front would: a declined test card maps to the decline
// token, any other card authorizes. Raw card data is never stored or logged.
const DECLINE_CARD_NUMBER = '4000000000000002';

/**
 * In-memory provider for local development and tests.
 *
 * It mimics a real provider with its own vocabulary (`requires_capture`,
 * `succeeded`, `canceled`, `declined`), which `#toProviderResult` translates into the
 * domain's ProviderResult. Those statuses never leave this file.
 */
class FakePaymentProvider extends PaymentProvider {
  // idempotencyKey -> ProviderResult, so retries with the same key never charge twice.
  #operations = new Map();
  #webhookSecret;

  constructor({ webhookSecret = 'fake-webhook-secret' } = {}) {
    super();
    this.#webhookSecret = webhookSecret;
  }

  async authorize({ paymentMethodToken, cardDetails, idempotencyKey }) {
    return this.#once(idempotencyKey, () => {
      const token = cardDetails ? this.#tokenForCard(cardDetails) : paymentMethodToken;
      if (token === PROVIDER_ERROR_TOKEN) {
        // Like a timeout: nothing is stored, so a retry with the same key runs again.
        throw new ProviderUnavailableError('Fake provider error (tok_provider_error)');
      }
      const reference = this.#newReference('ch');
      if (token === DECLINE_TOKEN) {
        return this.#toProviderResult('charge', 'declined', reference, 'card_declined');
      }
      return this.#toProviderResult('charge', 'requires_capture', reference);
    });
  }

  async capture({ providerReference, idempotencyKey }) {
    return this.#once(idempotencyKey, () =>
      this.#toProviderResult('capture', 'succeeded', providerReference),
    );
  }

  async refund({ idempotencyKey }) {
    return this.#once(idempotencyKey, () =>
      this.#toProviderResult('refund', 'succeeded', this.#newReference('re')),
    );
  }

  async voidAuthorization({ providerReference, idempotencyKey }) {
    return this.#once(idempotencyKey, () =>
      this.#toProviderResult('charge', 'canceled', providerReference),
    );
  }

  verifyWebhookSignature(rawBody, signature) {
    const expected = crypto.createHmac('sha256', this.#webhookSecret).update(rawBody).digest('hex');
    const received = Buffer.from(String(signature ?? ''));
    return (
      received.length === expected.length && crypto.timingSafeEqual(received, Buffer.from(expected))
    );
  }

  #tokenForCard(cardDetails) {
    return cardDetails?.number === DECLINE_CARD_NUMBER ? DECLINE_TOKEN : 'tok_card';
  }

  #once(idempotencyKey, run) {
    if (!this.#operations.has(idempotencyKey)) {
      this.#operations.set(idempotencyKey, run());
    }
    return this.#operations.get(idempotencyKey);
  }

  #newReference(prefix) {
    return `${prefix}_${crypto.randomUUID()}`;
  }

  #toProviderResult(operation, chargeStatus, providerReference, declineCode) {
    if (chargeStatus === 'declined') {
      return { status: 'FAILED', providerReference, declineReason: declineCode };
    }
    if (chargeStatus === 'requires_capture') {
      return { status: 'AUTHORIZED', providerReference };
    }
    if (chargeStatus === 'canceled') {
      return { status: 'VOID', providerReference };
    }
    if (chargeStatus === 'succeeded') {
      return { status: operation === 'refund' ? 'REFUNDED' : 'CAPTURED', providerReference };
    }
    return { status: 'PENDING', providerReference };
  }
}

module.exports = { FakePaymentProvider, DECLINE_TOKEN, PROVIDER_ERROR_TOKEN };
