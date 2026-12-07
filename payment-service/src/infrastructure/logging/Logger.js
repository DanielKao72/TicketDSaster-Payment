const pino = require('pino');
const { trace } = require('@opentelemetry/api');

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["stripe-signature"]',
  'req.headers.cookie',
  'req.headers["idempotency-key"]',
];

function createPinoLogger({ level = 'info', appEnv = 'production', destination } = {}) {
  const options = {
    level,
    base: { service: 'payment-service' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
    mixin() {
      const span = trace.getActiveSpan();
      if (!span) return {};
      const { traceId, spanId } = span.spanContext();
      return { trace_id: traceId, span_id: spanId };
    },
  };

  if (appEnv === 'development' && !destination) {
    try {
      require.resolve('pino-pretty');
      options.transport = {
        target: 'pino-pretty',
        options: { colorize: true },
      };
    } catch {
      // pino-pretty is a devDependency and may not be installed in Docker images
    }
  }

  return destination ? pino(options, destination) : pino(options);
}

module.exports = { createPinoLogger, REDACT_PATHS };
