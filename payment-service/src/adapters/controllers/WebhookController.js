// HTTP → use case. The route has already verified the provider signature and parsed
// the event into the domain's vocabulary.
const { trace, SpanStatusCode } = require('@opentelemetry/api');

const tracer = trace.getTracer('payment-service');

// Domain span around the webhook use case (issue #29). The span carries the
// Stripe event id/type and the outcome, so a webhook is findable in Tempo by
// event. The Booking notification this use case fires (fire-and-forget) is started
// inside this span's context, so its undici client span keeps this trace as its
// parent even though the webhook response has already gone out by the time the
// notification completes.
class WebhookController {
  #handleProviderWebhook;

  constructor({ handleProviderWebhook }) {
    this.#handleProviderWebhook = handleProviderWebhook;
  }

  receive = async (event) =>
    tracer.startActiveSpan('webhook.handle', async (span) => {
      span.setAttributes({
        'stripe.event_id': event.eventId,
        'stripe.event_type': event.type,
      });
      try {
        const result = await this.#handleProviderWebhook.execute(event);
        span.setAttributes({
          'webhook.outcome': result.outcome,
          ...(result.reason ? { 'webhook.reason': result.reason } : {}),
          ...(result.payment
            ? { 'payment.id': result.payment.id, 'payment.status': result.payment.status }
            : {}),
        });
        return result;
      } catch (err) {
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw err;
      } finally {
        span.end();
      }
    });
}

module.exports = { WebhookController };
