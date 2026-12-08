// Composition root: the only place that wires adapters into the app and starts the server.
// OpenTelemetry first: the instrumentations must register before express, pg and
// undici are required anywhere below (the same effect as `node --require` in
// `npm start`; calling initTelemetry() here is a no-op when it already ran).
const { initTelemetry, shutdownTelemetry } = require('./infrastructure/observability/Telemetry');

initTelemetry();

const Stripe = require('stripe');
const config = require('./infrastructure/config');
const { buildApp } = require('./infrastructure/express/App');
const { createKnex } = require('./infrastructure/database/Knex');
const { FakePaymentProvider } = require('./adapters/providers/FakePaymentProvider');
const { RetryingPaymentProvider } = require('./adapters/providers/RetryingPaymentProvider');
const { StripeWebhookAdapter } = require('./adapters/providers/StripeWebhookAdapter');
const { StripePaymentProvider } = require('./adapters/providers/StripePaymentProvider');
const {
  CircuitBreakerPaymentProvider,
} = require('./adapters/providers/CircuitBreakerPaymentProvider');
const { PostgresPaymentRepository } = require('./adapters/repositories/PostgresPaymentRepository');
const { PostgresIdempotencyStore } = require('./adapters/repositories/PostgresIdempotencyStore');
const {
  PostgresProcessedEventStore,
} = require('./adapters/repositories/PostgresProcessedEventStore');
const { InMemoryPaymentRepository } = require('./adapters/repositories/InMemoryPaymentRepository');
const { InMemoryIdempotencyStore } = require('./adapters/repositories/InMemoryIdempotencyStore');
const {
  InMemoryProcessedEventStore,
} = require('./adapters/repositories/InMemoryProcessedEventStore');
const { HttpBookingNotifier } = require('./adapters/notifiers/HttpBookingNotifier');
const { NoopBookingNotifier } = require('./adapters/notifiers/NoopBookingNotifier');
const { createPinoLogger } = require('./infrastructure/logging/Logger');
const { PinoLogger } = require('./adapters/logging/PinoLogger');

function buildStores() {
  if (config.paymentStore === 'postgres') {
    const knex = createKnex(config);
    return {
      paymentRepository: new PostgresPaymentRepository(knex),
      idempotencyStore: new PostgresIdempotencyStore(knex),
      processedEventStore: new PostgresProcessedEventStore(knex),
      knex,
    };
  }
  if (config.paymentStore === 'memory') {
    return {
      paymentRepository: new InMemoryPaymentRepository(),
      idempotencyStore: new InMemoryIdempotencyStore(),
      processedEventStore: new InMemoryProcessedEventStore(),
      knex: null,
    };
  }
  throw new Error(`PAYMENT_STORE must be 'postgres' or 'memory', got '${config.paymentStore}'`);
}

function buildPaymentProvider() {
  if (config.paymentProvider === 'fake') {
    return new RetryingPaymentProvider({ provider: new FakePaymentProvider() });
  }
  if (config.paymentProvider === 'stripe') {
    if (!config.stripe.secretKey) {
      throw new Error('STRIPE_SECRET_KEY is required when PAYMENT_PROVIDER=stripe');
    }
    // Retries belong to RetryingPaymentProvider, so the SDK does none of its own.
    // The SDK timeout is below the decorator's 5000 ms so the SDK fails first, cleanly.
    const client = new Stripe(config.stripe.secretKey, { timeout: 4500, maxNetworkRetries: 0 });
    const stripeProvider = new StripePaymentProvider({
      client,
      webhookSecret: config.stripe.webhookSecret,
    });
    const retrying = new RetryingPaymentProvider({ provider: stripeProvider });
    return new CircuitBreakerPaymentProvider({ provider: retrying });
  }
  throw new Error(`PAYMENT_PROVIDER must be 'fake' or 'stripe', got '${config.paymentProvider}'`);
}

const pinoLogger = createPinoLogger({
  level: config.logLevel,
  appEnv: config.appEnv,
});
const logger = new PinoLogger(pinoLogger);

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception');
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled rejection');
  process.exit(1);
});

function buildBookingNotifier(appLogger) {
  if (config.booking.notifyUrl) {
    return new HttpBookingNotifier({
      notifyUrl: config.booking.notifyUrl,
      serviceToken: config.booking.serviceToken,
      timeoutMs: config.booking.notifyTimeoutMs,
      logger: appLogger,
    });
  }
  return new NoopBookingNotifier();
}

// Fail fast: refuse to start without the settings the service needs (JWT, store, provider).
config.validateConfig();

// Provider webhooks always come from Stripe, so this adapter is wired whatever
// PAYMENT_PROVIDER is.
const webhookAdapter = new StripeWebhookAdapter({
  webhookSecret: config.stripe.webhookSecret,
});

const { knex, ...stores } = buildStores();

const app = buildApp({
  ...stores,
  paymentProvider: buildPaymentProvider(),
  bookingNotifier: buildBookingNotifier(logger),
  webhookAdapter,
  jwtConfig: config.jwt,
  rateLimitOptions: config.rateLimit,
  authorizeOptions: config.authorize,
  logger,
  pinoLogger,
});

const server = app.listen(config.port, () => {
  logger.info(
    {
      port: config.port,
      paymentStore: config.paymentStore,
      paymentProvider: config.paymentProvider,
    },
    'payment service listening',
  );
});

// Graceful shutdown (issue #29): stop accepting connections, flush buffered
// spans to the collector, then close the database pool. Buffered spans would
// otherwise be lost when the container stops.
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Payment Service received ${signal}, shutting down...`);
  const forceExit = setTimeout(() => process.exit(1), 10_000);
  forceExit.unref();
  server.close(async () => {
    try {
      await shutdownTelemetry();
    } catch (err) {
      console.error(`Failed to flush telemetry on shutdown: ${err?.message ?? err}`);
    }
    try {
      if (knex) await knex.destroy();
    } catch (err) {
      console.error(`Failed to close the database pool on shutdown: ${err?.message ?? err}`);
    }
    clearTimeout(forceExit);
    process.exit(0);
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
