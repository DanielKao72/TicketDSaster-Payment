// Runs the expiry sweep (ExpirePaymentsUseCase) every intervalMs. A run never overlaps
// the previous one: if a run is still going when the timer fires, that tick is skipped.
// The timer is unref'd so it never keeps the process alive. Returns stop().
function startExpirySweep({ expirePayments, intervalMs, logger }) {
  let running = false;

  async function run() {
    if (running) return;
    running = true;
    try {
      const { voided, failed } = await expirePayments.execute();
      if (voided.length > 0) {
        logger.info({ voided: voided.length, paymentIds: voided }, 'expired payments voided');
      }
      for (const { paymentId, error } of failed) {
        logger.warn(
          { paymentId, err: { message: error?.message, name: error?.name } },
          'could not void an expired payment, retrying on the next sweep',
        );
      }
    } catch (err) {
      logger.error({ err: { message: err?.message, name: err?.name } }, 'expiry sweep failed');
    } finally {
      running = false;
    }
  }

  const timer = setInterval(run, intervalMs);
  timer.unref();
  return { run, stop: () => clearInterval(timer) };
}

module.exports = { startExpirySweep };
