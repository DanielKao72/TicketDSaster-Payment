const {
  DomainError,
  InvalidMoneyError,
  InvalidPaymentTransitionError,
  PaymentNotFoundError,
  PaymentAlreadyExistsError,
  PaymentAccessDeniedError,
  SessionExpiredError,
  ProviderUnavailableError,
  ProviderRejectedRequestError,
} = require('../../../core/domain/DomainErrors');
const { HttpError } = require('../HttpError');
const { getActiveTraceId } = require('../../observability/Telemetry');

const STATUS_BY_ERROR = new Map([
  [InvalidMoneyError, 400],
  [PaymentAccessDeniedError, 403],
  [PaymentNotFoundError, 404],
  [InvalidPaymentTransitionError, 409],
  [PaymentAlreadyExistsError, 409],
  // 409 like any payment that is not AUTHORIZED: Booking maps it to PAYMENT_NOT_AUTHORIZED.
  [SessionExpiredError, 409],
  [ProviderUnavailableError, 502],
  [ProviderRejectedRequestError, 502],
]);

function statusFor(err) {
  if (err instanceof HttpError) return err.status;
  // express.json() errors (malformed JSON, body too large) carry their own 4xx status.
  if (err.type && Number.isInteger(err.status) && err.status < 500) return err.status;
  for (const [ErrorType, status] of STATUS_BY_ERROR) {
    if (err instanceof ErrorType) return status;
  }
  return 500;
}

// Express recognizes error handlers by their four parameters, so `next` must stay.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const status = statusFor(err);
  // Booking quotes the trace id in bug reports; it is the same id the response
  // carries in the traceresponse / X-Trace-Id headers. Omitted when tracing is
  // disabled (no active span) instead of inventing one.
  const traceId = getActiveTraceId();

  if (status === 500) {
    // Log only the error itself: request bodies may carry payment details.
    // Extract only safe properties. Avoid printing the entire `err` object
    // because third-party libraries might attach the original payload with tokens.
    req.log?.error(
      {
        err: {
          message: err.message,
          name: err.name,
          stack: err.stack,
        },
      },
      'unhandled internal server error',
    );
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        ...(traceId ? { traceId } : {}),
      },
    });
    return;
  }

  if (err instanceof ProviderRejectedRequestError) {
    // A setup problem nobody sees otherwise: the buyer only gets a 502. Log the
    // provider's own answer (type, message, request id), never the request.
    const { type, message, requestId } = err.providerError ?? {};
    req.log?.error(
      { err: { name: err.name, code: err.code }, provider: { type, message, requestId } },
      'payment provider rejected the request',
    );
  }

  const code = err instanceof DomainError || err instanceof HttpError ? err.code : 'BAD_REQUEST';
  res.status(status).json({
    error: { code, message: err.message, ...(traceId ? { traceId } : {}) },
  });
}

module.exports = { errorHandler };
