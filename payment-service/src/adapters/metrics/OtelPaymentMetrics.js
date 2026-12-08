const api = require('@opentelemetry/api');
const { PaymentMetrics } = require('../../ports/outbound/PaymentMetrics');

const BOUNDED_DECLINE_REASONS = new Set([
  'card_declined',
  'insufficient_funds',
  'expired_card',
  'incorrect_cvc',
  'processing_error',
  'authentication_required',
  'fraudulent',
  'lost_card',
  'stolen_card',
  'do_not_honor',
  'provider_declined',
  'unknown',
]);

function normalizeDeclineReason(reason) {
  if (!reason || typeof reason !== 'string') return 'unknown';
  const normalized = reason.trim().toLowerCase();
  return BOUNDED_DECLINE_REASONS.has(normalized) ? normalized : 'other';
}

class OtelPaymentMetrics extends PaymentMetrics {
  constructor({ meter = api.metrics.getMeter('payment-service.business') } = {}) {
    super();
    this.statusTransitions = meter.createCounter('payment_status_transitions_total', {
      description: 'Total payment status transitions',
    });
    this.created = meter.createCounter('payment_created_total', {
      description: 'Total payments created by result and currency',
    });
    this.amountMinor = meter.createCounter('payment_amount_minor_total', {
      description: 'Total captured and refunded volume in minor units',
    });
    this.declines = meter.createCounter('payment_declines_total', {
      description: 'Total payment declines by normalized reason',
    });
    this.sessionConflicts = meter.createCounter('payment_session_conflicts_total', {
      description: 'Total active payment per session conflicts',
    });
    this.webhookEvents = meter.createCounter('payment_webhook_events_total', {
      description: 'Total provider webhook events processed',
    });
  }

  paymentTransitioned({ from, to, trigger }) {
    this.statusTransitions.add(1, { from, to, trigger });
  }

  paymentCreated({ result, currency }) {
    this.created.add(1, { result, currency });
  }

  paymentAmountRecorded({ amountMinor, currency, status }) {
    this.amountMinor.add(amountMinor, { currency, status });
  }

  paymentDeclined({ reason }) {
    this.declines.add(1, { reason: normalizeDeclineReason(reason) });
  }

  paymentSessionConflict() {
    this.sessionConflicts.add(1);
  }

  webhookProcessed({ type, outcome, reason }) {
    const attrs = { type: type || 'unknown', outcome };
    if (reason) attrs.reason = reason;
    this.webhookEvents.add(1, attrs);
  }
}

module.exports = { OtelPaymentMetrics, normalizeDeclineReason };
