const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const api = require('@opentelemetry/api');
const { getRPCMetadata, RPCType } = require('@opentelemetry/core');
const healthRoutes = require('./routes/HealthRoutes');
const { buildPaymentRoutes } = require('./routes/PaymentRoutes');
const { buildWebhookRoutes } = require('./routes/WebhookRoutes');
const { errorHandler } = require('./middlewares/ErrorHandler');
const { traceResponse } = require('./middlewares/TraceResponse');
const { cors } = require('./middlewares/Cors');
const { PaymentController } = require('../../adapters/controllers/PaymentController');
const { WebhookController } = require('../../adapters/controllers/WebhookController');
const { NoopPaymentMetrics } = require('../../adapters/metrics/NoopPaymentMetrics');
const { NoopLogger } = require('../../adapters/logging/NoopLogger');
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

// One access log line per request (issue #28): the route template, never the raw
// URL, and the user id (a UUID, not PII).
function accessFields(req, res) {
  return {
    method: req.method,
    route: req.route ? `${req.baseUrl || ''}${req.route.path}` : 'unmatched',
    status: res.statusCode,
    user_id: req.user?.id ?? null,
    idempotent_replayed: res.getHeader('Idempotent-Replayed') === 'true',
  };
}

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
  // Front origins allowed to call PATCH /authorize from the browser (config.cors).
  corsOptions = {},
  // pino instance for the request logs (src/index.js). Without it (tests) no request is logged.
  pinoLogger = null,
  // paymentMetrics defaults to Noop so tests that don't pass it still work.
  paymentMetrics = new NoopPaymentMetrics(),
  // Logger port for the domain event logs (PinoLogger in src/index.js).
  logger = new NoopLogger(),
  // Provider name written on the domain logs (config.paymentProvider).
  providerName = null,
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
        // The access fields are added only when the request ends: customProps would
        // also run when it starts (before routing and auth), writing route, status
        // and user_id twice on the same line.
        customSuccessObject: (req, res, value) => ({ ...value, ...accessFields(req, res) }),
        customErrorObject: (req, res, error, value) => ({ ...value, ...accessFields(req, res) }),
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
      // baseUrl is the mount path (/payments or /init): a bounded label, never an id.
      rateLimitCounter.add(1, { route: req.baseUrl || 'unmatched' });
      res.status(options.statusCode).send(options.message);
    },
    ...rateLimitOptions,
  });
  // The Front calls PATCH /authorize from the browser (issue #40). CORS runs before
  // the limiter so a 429 still reaches the page.
  app.use('/authorize', cors(corsOptions));
  app.use('/payments', limiter);
  app.use('/init', limiter);
  app.use('/authorize', limiter);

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
      logger,
      providerName,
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
      logger,
    });
    app.use(buildWebhookRoutes({ webhookController, webhookAdapter }));
  }

  // No route matched. The http instrumentation takes http.route from the RPC
  // metadata, so set it to a fixed value: 404s are counted under
  // http_route="unmatched" instead of without a route (issue #30), and the raw URL
  // never becomes a label.
  app.use((req, res) => {
    const rpcMetadata = getRPCMetadata(api.context.active());
    if (rpcMetadata?.type === RPCType.HTTP) rpcMetadata.route = 'unmatched';
    res.status(404).json({
      error: { code: 'NOT_FOUND', message: `Cannot ${req.method} ${req.path}` },
    });
  });

  app.use(errorHandler);

  return app;
}

module.exports = { buildApp };
