const { NotImplementedError, ensurePortImplementation } = require('../Port');

// Outbound port: records domain/business payment metrics without coupling
// src/core to OpenTelemetry or any metrics SDK.
class PaymentMetrics {
  constructor() {
    ensurePortImplementation(this, PaymentMetrics);
  }

  paymentTransitioned({ from, to, trigger }) {
    throw new NotImplementedError('PaymentMetrics.paymentTransitioned');
  }

  paymentCreated({ result, currency }) {
    throw new NotImplementedError('PaymentMetrics.paymentCreated');
  }

  paymentAmountRecorded({ amountMinor, currency, status }) {
    throw new NotImplementedError('PaymentMetrics.paymentAmountRecorded');
  }

  paymentDeclined({ reason }) {
    throw new NotImplementedError('PaymentMetrics.paymentDeclined');
  }

  paymentSessionConflict() {
    throw new NotImplementedError('PaymentMetrics.paymentSessionConflict');
  }

  webhookProcessed({ type, outcome, reason }) {
    throw new NotImplementedError('PaymentMetrics.webhookProcessed');
  }
}

module.exports = { PaymentMetrics };
