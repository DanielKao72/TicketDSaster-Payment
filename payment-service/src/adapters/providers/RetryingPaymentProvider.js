const api = require('@opentelemetry/api');
const { PaymentProvider } = require('../../ports/outbound/PaymentProvider');
const { ProviderUnavailableError } = require('../../core/domain/DomainErrors');
const { PaymentStatus } = require('../../core/domain/PaymentStatus');

/**
 * Decorator that adds a timeout and retries with exponential backoff to any provider
 * adapter. Only ProviderUnavailableError (and timeouts) are retried; a declined payment
 * is a result, not an error. Every retry sends the same request, so the same
 * idempotencyKey, and the provider never charges twice.
 */
class RetryingPaymentProvider extends PaymentProvider {
  #provider;
  #retries;
  #baseDelayMs;
  #timeoutMs;
  #durationHistogram;
  #retriesCounter;

  constructor({
    provider,
    retries = 2,
    baseDelayMs = 200,
    timeoutMs = 5000,
    meter = api.metrics.getMeter('payment-service.provider'),
  }) {
    super();
    this.#provider = provider;
    this.#retries = retries;
    this.#baseDelayMs = baseDelayMs;
    this.#timeoutMs = timeoutMs;
    this.#durationHistogram = meter.createHistogram('payment_provider_request_duration_seconds', {
      description: 'Duration of provider requests per attempt in seconds',
    });
    this.#retriesCounter = meter.createCounter('payment_provider_retries_total', {
      description: 'Total provider request retries by operation',
    });
  }

  async authorize(request) {
    return this.#withRetries('authorize', () => this.#provider.authorize(request));
  }

  async capture(request) {
    return this.#withRetries('capture', () => this.#provider.capture(request));
  }

  async refund(request) {
    return this.#withRetries('refund', () => this.#provider.refund(request));
  }

  async voidAuthorization(request) {
    return this.#withRetries('voidAuthorization', () => this.#provider.voidAuthorization(request));
  }

  verifyWebhookSignature(rawBody, signature) {
    return this.#provider.verifyWebhookSignature(rawBody, signature);
  }

  async #withRetries(operationName, operation) {
    for (let attempt = 0; ; attempt += 1) {
      const startNs = process.hrtime.bigint();
      try {
        const result = await this.#withTimeout(operation());
        const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
        const outcome = result?.status === PaymentStatus.FAILED ? 'declined' : 'ok';
        this.#durationHistogram.record(durationSec, { operation: operationName, outcome });
        return result;
      } catch (err) {
        const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
        const isTimeout =
          err instanceof ProviderUnavailableError && err.message.includes('timed out');
        const outcome = isTimeout ? 'timeout' : 'unavailable';
        this.#durationHistogram.record(durationSec, { operation: operationName, outcome });

        if (!(err instanceof ProviderUnavailableError) || attempt >= this.#retries) throw err;
        this.#retriesCounter.add(1, { operation: operationName });
        await new Promise((resolve) => setTimeout(resolve, this.#baseDelayMs * 2 ** attempt));
      }
    }
  }

  async #withTimeout(promise) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new ProviderUnavailableError('The payment provider timed out')),
        this.#timeoutMs,
      );
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { RetryingPaymentProvider };
