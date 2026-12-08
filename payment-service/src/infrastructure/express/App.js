const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const api = require('@opentelemetry/api');
const healthRoutes = require('./routes/HealthRoutes');
const { buildPaymentRoutes } = require('./routes/PaymentRoutes');
const { buildWebhookRoutes } = require('./routes/WebhookRoutes');
const { errorHandler } = require('./middlewares/ErrorHandler');
const { traceResponse } = require('./middlewares/TraceResponse');
const { PaymentController } = require('../../adapters/controllers/PaymentController');
const { WebhookController } = require('../../adapters/controllers/WebhookController');
const { NoopPaymentMetrics } = require('../../adapters/metrics/NoopPaymentMetrics');
const { CreatePaymentUseCase } = require('../../core/use-cases/CreatePaymentUseCase');
const { GetPaymentUseCase } = require('../../core/use-cases/GetPaymentUseCase');
const { CapturePaymentUseCase } = require('../../core/use-cases/CapturePaymentUseCase');
const { RefundPaymentUseCase } = require('../../core/use-cases/RefundPaymentUseCase');
const pinoHttp = require('pino-http');
const { AuthorizePaymentUseCase } = require('../../core/use-cases/AuthorizePaymentUseCase');
const { InitPaymentUseCase } = require('../../core/use-cases/InitPaymentUseCase');
const {
  HandleProviderWebhookUseCase,
} = require('../../core/use-cases/HandleProviderWebhookUseCase');

// The composition root (src/index.js) passes the adapters here. Without them (e.g. in
// the health test) only /health is mounted.
function buildApp({
  paymentRepository,
  paymentProvider,
  idempotencyStore,
  jwtConfig,
  rateLimitOptions = {},
  processedEventStore,
  webhookAdapter,
  // Attempt limit and window for PATCH /authorize (config.authorize in src/index.js).
  authorizeOptions = {},
  // pino instance for the request logs (src/index.js). Without it (tests) no request is logged.
  pinoLogger = null,
  // paymentMetrics defaults to Noop so tests that don't pass it still work.
  paymentMetrics = new NoopPaymentMetrics(),
} = {}) {
  const app = express();

  app.use(helmet());

  // Every response carries the trace id (traceresponse / X-Trace-Id). It runs
  // first so error responses get the headers too.
  app.use(traceResponse);

  if (pinoLogger) {
    app.use(
      pinoHttp({
        logger: pinoLogger,
        autoLogging: {
          ignore: (req) => req.method === 'GET' && req.url === '/health',
        },
        customAttributeKeys: {
          responseTime: 'duration_ms',
        },
        serializers: {
          req: (req) => ({
            method: req.method,
            headers: req.headers,
          }),
          res: (res) => ({
            status: res.statusCode,
          }),
        },
        customProps: (req, res) => ({
          method: req.method,
          route: req.route ? `${req.baseUrl || ''}${req.route.path}` : 'unmatched',
          status: res.statusCode,
          user_id: req.user?.id ?? null,
          idempotent_replayed: res.getHeader('Idempotent-Replayed') === 'true',
        }),
      }),
    );
  }

  const meter = api.metrics.getMeter('payment-service.http');
  const rateLimitCounter = meter.createCounter('payment_rate_limit_exceeded_total', {
    description: 'Total requests rejected with 429 by express-rate-limit on /payments',
  });

  // Only the payment endpoints are rate limited: /health is polled by the orchestrator
  // and provider webhooks must never be dropped. src/index.js passes config.rateLimit.
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests, please try again later.' },
    },
    handler: (req, res, next, options) => {
      rateLimitCounter.add(1, { route: '/payments' });
      res.status(options.statusCode).send(options.message);
    },
    ...rateLimitOptions,
  });
  app.use('/payments', limiter);
  app.use('/init', limiter);

  // rawBody keeps the exact bytes the provider signed, for webhook signature checks.
  app.use(express.json({ limit: '100kb', verify: (req, res, buf) => (req.rawBody = buf) }));

  app.use(healthRoutes);

  if (paymentRepository) {
    const ports = { paymentRepository, paymentProvider, paymentMetrics };
    const paymentController = new PaymentController({
      createPayment: new CreatePaymentUseCase(ports),
      getPayment: new GetPaymentUseCase(ports),
      capturePayment: new CapturePaymentUseCase(ports),
      refundPayment: new RefundPaymentUseCase(ports),
      authorizePayment: new AuthorizePaymentUseCase({
        ...ports,
        maxAttempts: authorizeOptions.maxAttempts,
        windowMs: authorizeOptions.windowMs,
      }),
      initPayment: new InitPaymentUseCase(ports),
    });
    // Pass jwtConfig down to the routes
    app.use(buildPaymentRoutes({ paymentController, idempotencyStore, jwtConfig }));
  }

  if (paymentRepository && processedEventStore && webhookAdapter) {
    const webhookController = new WebhookController({
      handleProviderWebhook: new HandleProviderWebhookUseCase({
        paymentRepository,
        processedEventStore,
        paymentMetrics,
      }),
    });
    app.use(buildWebhookRoutes({ webhookController, webhookAdapter }));
  }

  app.use(errorHandler);

  return app;
}

module.exports = { buildApp };
