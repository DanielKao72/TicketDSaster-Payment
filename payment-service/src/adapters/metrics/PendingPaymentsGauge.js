const api = require('@opentelemetry/api');

// Observable gauges for the payments stuck in PENDING (issue #31). A payment waits
// in PENDING for a provider result (3DS / async), which only arrives through the
// Stripe webhook: while that route is not reachable, these gauges are the only
// signal that payments are piling up.
//
// The repository is queried once per metric export (every 15 s), and only while
// the SDK exports metrics. A failed query skips that observation and is logged;
// it never throws into the SDK.
function registerPendingPaymentsGauges({
  paymentRepository,
  logger,
  meter = api.metrics.getMeter('payment-service.business'),
  now = () => Date.now(),
}) {
  const count = meter.createObservableGauge('payment_pending_count', {
    description: 'Payments currently in PENDING status',
  });
  const age = meter.createObservableGauge('payment_pending_age_seconds', {
    description: 'Age in seconds of the oldest payment in PENDING status (0 when none)',
  });

  const observe = async (result) => {
    try {
      const summary = await paymentRepository.pendingSummary();
      const ageSeconds = summary.oldestCreatedAt
        ? Math.max(0, (now() - summary.oldestCreatedAt.getTime()) / 1000)
        : 0;
      result.observe(count, summary.count, { status: 'PENDING' });
      result.observe(age, ageSeconds, { status: 'PENDING' });
    } catch (err) {
      logger?.warn({ err: { message: err.message, name: err.name } }, 'pending gauge failed');
    }
  };

  meter.addBatchObservableCallback(observe, [count, age]);
  return { observe };
}

module.exports = { registerPendingPaymentsGauges };
