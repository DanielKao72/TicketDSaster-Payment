const { PaymentMetrics } = require('../../ports/outbound/PaymentMetrics');

/**
 * No-op adapter used as default in tests and when metrics are not wired.
 */
class NoopPaymentMetrics extends PaymentMetrics {
  paymentTransitioned() {}

  paymentCreated() {}

  paymentAmountRecorded() {}

  paymentDeclined() {}

  paymentSessionConflict() {}

  webhookProcessed() {}
}

module.exports = { NoopPaymentMetrics };
