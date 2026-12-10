const { PaymentProvider } = require('../../ports/outbound/PaymentProvider');
const {
  ProviderUnavailableError,
  ProviderRejectedRequestError,
} = require('../../core/domain/DomainErrors');
const { testPaymentMethodFor } = require('./StripeTestCards');

const OUTAGE_ERROR_TYPES = new Set([
  'StripeConnectionError',
  'StripeAPIError',
  'StripeRateLimitError',
]);

class StripePaymentProvider extends PaymentProvider {
  #client;
  #webhookSecret;
  #testMode;

  // testMode: the client uses a test key (sk_test_). Only then are Stripe's test
  // card numbers swapped for their test PaymentMethods (see StripeTestCards.js).
  constructor({ client, webhookSecret, testMode = false }) {
    super();
    this.#client = client;
    this.#webhookSecret = webhookSecret;
    this.#testMode = testMode;
  }

  async authorize({
    paymentId,
    amount,
    currency,
    paymentMethodToken,
    cardDetails,
    idempotencyKey,
  }) {
    return this.#run(async () => {
      // PATCH /authorize sends the buyer's card: serialize it into a PaymentMethod
      // through Stripe. The raw number/expiry/cvv are never stored or logged here;
      // only the resulting PaymentMethod id reaches the PaymentIntent.
      let paymentMethod = paymentMethodToken;
      const testPaymentMethod =
        cardDetails && this.#testMode ? testPaymentMethodFor(cardDetails.number) : null;
      if (testPaymentMethod) {
        paymentMethod = testPaymentMethod;
      } else if (cardDetails) {
        const method = await this.#client.paymentMethods.create({
          type: 'card',
          card: {
            number: cardDetails.number,
            exp_month: Number(cardDetails.expiry.split('/')[0]),
            exp_year: Number(`20${cardDetails.expiry.split('/')[1]}`),
            cvc: cardDetails.cvv,
          },
        });
        paymentMethod = method.id;
      }
      return this.#client.paymentIntents.create(
        {
          amount,
          currency: currency.toLowerCase(),
          payment_method: paymentMethod,
          capture_method: 'manual',
          confirm: true,
          automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
          metadata: { paymentId },
        },
        { idempotencyKey: `${idempotencyKey}:authorize` },
      );
    });
  }

  async capture({ providerReference, amount, idempotencyKey }) {
    return this.#run(() =>
      this.#client.paymentIntents.capture(
        providerReference,
        { amount_to_capture: amount },
        { idempotencyKey: `${idempotencyKey}:capture` }, // [Tarea 2]
      ),
    );
  }

  // providerReference is the PaymentIntent id saved by authorize (payment.chargeReference).
  async refund({ providerReference, amount, idempotencyKey }) {
    return this.#run(
      () =>
        this.#client.refunds.create(
          { payment_intent: providerReference, amount },
          { idempotencyKey: `${idempotencyKey}:refund` },
        ),
      (refund) => this.#toRefundResult(refund),
    );
  }

  // Cancels the uncaptured PaymentIntent, which releases the hold on the buyer's card.
  async voidAuthorization({ providerReference, idempotencyKey }) {
    return this.#run(
      () =>
        this.#client.paymentIntents.cancel(
          providerReference,
          { cancellation_reason: 'abandoned' },
          { idempotencyKey: `${idempotencyKey}:void` },
        ),
      (intent) => this.#toVoidResult(intent),
    );
  }

  verifyWebhookSignature(rawBody, signature) {
    if (!this.#webhookSecret || !signature) return false;
    try {
      this.#client.webhooks.constructEvent(rawBody, signature, this.#webhookSecret);
      return true;
    } catch {
      return false;
    }
  }

  async #run(operation, toResult = (intent) => this.#toProviderResult(intent)) {
    let response;
    try {
      response = await operation();
    } catch (err) {
      return this.#fromError(err);
    }
    return toResult(response);
  }

  #toProviderResult(intent) {
    switch (intent.status) {
      case 'requires_capture': // authorized, waiting for capture
        return { status: 'AUTHORIZED', providerReference: intent.id };
      case 'succeeded': // captured
        return { status: 'CAPTURED', providerReference: intent.id };
      case 'requires_action':
        return {
          status: 'PENDING',
          providerReference: intent.id,
          nextAction: {
            type: intent.next_action?.type ?? null,
            clientSecret: intent.client_secret,
          },
        };
      case 'processing': // Stripe is still working; the result arrives by webhook
        return { status: 'PENDING', providerReference: intent.id };
      default:
        throw new Error(`Unexpected Stripe PaymentIntent status: ${intent.status}`);
    }
  }

  // Only a canceled PaymentIntent means the hold was released.
  #toVoidResult(intent) {
    if (intent.status === 'canceled') return { status: 'VOID', providerReference: intent.id };
    throw new Error(`Unexpected Stripe PaymentIntent status after cancel: ${intent.status}`);
  }

  // Stripe Refund statuses, which differ from PaymentIntent statuses.
  #toRefundResult(refund) {
    switch (refund.status) {
      case 'succeeded':
        return { status: 'REFUNDED', providerReference: refund.id };
      case 'pending':
      case 'requires_action': // the result arrives by the charge.refunded webhook
        return { status: 'PENDING', providerReference: refund.id };
      case 'failed':
      case 'canceled':
        return {
          status: 'FAILED',
          providerReference: refund.id,
          declineReason: refund.failure_reason ?? null,
        };
      default:
        throw new Error(`Unexpected Stripe Refund status: ${refund.status}`);
    }
  }

  #fromError(err) {
    // Stripe also answers with a StripeCardError, but with no code and no
    // decline_code, when the account may not send raw card numbers ("Sending credit
    // card numbers directly to the Stripe API is generally unsafe"). The card was
    // never judged, so it is not a decline: telling the buyer so would be wrong and
    // would spend one of their attempts.
    if (err?.type === 'StripeCardError' && !err.code && !err.decline_code) {
      throw new ProviderRejectedRequestError(undefined, {
        type: err.type,
        message: err.message,
        requestId: err.requestId ?? null,
      });
    }
    if (err?.type === 'StripeCardError') {
      return {
        status: 'FAILED',
        providerReference: err.payment_intent?.id ?? null,
        declineReason: err.decline_code ?? err.code,
      };
    }
    if (OUTAGE_ERROR_TYPES.has(err?.type) || err?.statusCode >= 500) {
      const unavailable = new ProviderUnavailableError();
      unavailable.cause = err;
      throw unavailable;
    }
    throw err;
  }
}

module.exports = { StripePaymentProvider };
