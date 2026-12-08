// HTTP → use case. The route has already verified the provider signature and parsed
// the event into the domain's vocabulary.
const { trace, SpanStatusCode } = require('@opentelemetry/api');

const { NoopLogger } = require('../logging/NoopLogger');

const tracer = trace.getTracer('payment-service');

// Domain span around the webhook use case (issue #29). The span carries the
// Stripe event id/type and the outcome, so a webhook is findable in Tempo by
// event. Each processed event also writes one info log line with its outcome
// (issue #28).
class WebhookController {
  #handleProviderWebhook;
  #logger;

  constructor({ handleProviderWebhook, logger = new NoopLogger() }) {
    this.#handleProviderWebhook = handleProviderWebhook;
    this.#logger = logger;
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
        this.#logger.info(
          {
            eventId: event.eventId,
            eventType: event.type,
            outcome: result.outcome,
            ...(result.reason ? { reason: result.reason } : {}),
            ...(result.payment
              ? { paymentId: result.payment.id, status: result.payment.status }
              : {}),
          },
          'webhook processed',
        );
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
