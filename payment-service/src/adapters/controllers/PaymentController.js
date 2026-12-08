// HTTP → use case. The HTTP status of a provider operation comes from the Transaction
// it recorded: SUCCEEDED is a success, PENDING is 202 (result arrives later) and
// FAILED is 422 (the provider declined it).
const { trace, SpanStatusCode } = require('@opentelemetry/api');
const { CircuitOpenError } = require('../providers/CircuitBreakerPaymentProvider');
const { NoopLogger } = require('../logging/NoopLogger');

const tracer = trace.getTracer('payment-service');

const STATUS_BY_TRANSACTION = { PENDING: 202, FAILED: 422 };

function toResponse(payment) {
  return {
    id: payment.id,
    sessionId: payment.sessionId,
    userId: payment.userId,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    ...(payment.declineReason ? { declineReason: payment.declineReason } : {}),
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
  };
}

function statusAfterProviderCall(payment, successStatus) {
  const last = payment.transactions.at(-1);
  return STATUS_BY_TRANSACTION[last?.status] ?? successStatus;
}

// Domain span around a use case (issue #29). The core stays framework-free: the
// span lives here, in the adapter, and only names the use case (payment.create,
// payment.capture, payment.refund). Provider errors are recorded and mark the span
// ERROR; a tripped circuit breaker is flagged so it is visible in the trace.
async function withUseCaseSpan(name, fn) {
  return tracer.startActiveSpan(name, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      if (err instanceof CircuitOpenError) span.setAttribute('circuit.state', 'OPEN');
      throw err;
    } finally {
      span.end();
    }
  });
}

function setPaymentAttributes(span, payment) {
  const last = payment.transactions.at(-1);
  span.setAttributes({
    'payment.id': payment.id,
    'payment.status': payment.status,
    ...(last ? { 'payment.provider_status': last.status } : {}),
  });
}

// Log message of a payment that reached a status through the API (issue #28).
const EVENT_BY_STATUS = {
  INITIALIZED: 'payment initialized',
  PENDING: 'payment pending',
  AUTHORIZED: 'payment authorized',
  CAPTURED: 'payment captured',
  FAILED: 'payment failed',
  REFUNDED: 'payment refunded',
  VOID: 'payment voided',
};

// HTTP status of a PATCH /authorize answer, by the token status it reports.
const AUTHORIZE_STATUS = {
  AUTHORIZED: 200,
  CAPTURED: 200,
  PENDING: 202,
  DECLINED: 400,
  VOID: 429,
};

class PaymentController {
  #initPayment;
  #createPayment;
  #getPayment;
  #capturePayment;
  #refundPayment;
  #authorizePayment;
  #logger;
  #providerName;

  constructor({
    initPayment,
    createPayment,
    getPayment,
    capturePayment,
    refundPayment,
    authorizePayment,
    logger = new NoopLogger(),
    providerName = null,
  }) {
    this.#initPayment = initPayment;
    this.#createPayment = createPayment;
    this.#getPayment = getPayment;
    this.#capturePayment = capturePayment;
    this.#refundPayment = refundPayment;
    this.#authorizePayment = authorizePayment;
    this.#logger = logger;
    this.#providerName = providerName;
  }

  // One info line per domain event, findable in Loki with `| json | paymentId="…"`.
  // Only ids, statuses and the decline code: never amounts with card data, tokens or
  // request bodies.
  #logPayment(payment, operation) {
    this.#logger.info(
      {
        paymentId: payment.id,
        sessionId: payment.sessionId,
        status: payment.status,
        operation,
        ...(this.#providerName ? { provider: this.#providerName } : {}),
        ...(payment.declineReason ? { declineReason: payment.declineReason } : {}),
      },
      EVENT_BY_STATUS[payment.status] ?? 'payment updated',
    );
  }

  init = async (req, res) => {
    const { created, payment } = await withUseCaseSpan('payment.init', async (span) => {
      const result = await this.#initPayment.execute(req.body);
      setPaymentAttributes(span, result.payment);
      return result;
    });
    if (created) this.#logPayment(payment, 'init');
    // paymentId: Booking captures with it, and the random token no longer carries it (#40).
    res.status(created ? 201 : 200).json({
      token: payment.token,
      expiresAt: payment.expiresAt,
      paymentId: payment.id,
    });
  };

  create = async (req, res) => {
    const payment = await withUseCaseSpan('payment.create', async (span) => {
      const payment = await this.#createPayment.execute({
        ...req.body,
        userId: req.user.id,
        idempotencyKey: req.get('Idempotency-Key'),
      });
      setPaymentAttributes(span, payment);
      return payment;
    });
    this.#logPayment(payment, 'create');
    // nextAction only appears with a 202, while the customer still has to act.
    res.status(statusAfterProviderCall(payment, 201)).json({
      ...toResponse(payment),
      ...(payment.nextAction ? { nextAction: payment.nextAction } : {}),
    });
  };

  getById = async (req, res) => {
    const payment = await this.#getPayment.execute({
      userId: req.user.id,
      paymentId: req.params.paymentId,
    });
    res.status(200).json(toResponse(payment));
  };

  getBySession = async (req, res) => {
    const payment = await this.#getPayment.execute({
      userId: req.user.id,
      sessionId: req.query.sessionId,
    });
    res.status(200).json(toResponse(payment));
  };

  capture = async (req, res) => {
    const payment = await withUseCaseSpan('payment.capture', async (span) => {
      const payment = await this.#capturePayment.execute({
        paymentId: req.params.paymentId,
        idempotencyKey: req.get('Idempotency-Key'),
      });
      setPaymentAttributes(span, payment);
      return payment;
    });
    this.#logPayment(payment, 'capture');
    res.status(statusAfterProviderCall(payment, 200)).json(toResponse(payment));
  };

  // PATCH /capture answers { status } only: Booking holds the token from /init
  // and retries on timeout, expecting 200 { status: "CAPTURED" } even if already captured.
  captureByToken = async (req, res) => {
    const { payment, alreadyCaptured } = await withUseCaseSpan('payment.capture', async (span) => {
      const result = await this.#capturePayment.executeByToken({
        token: req.body.token,
        idempotencyKey: req.get('Idempotency-Key'),
      });
      setPaymentAttributes(span, result.payment);
      return result;
    });
    if (!alreadyCaptured) this.#logPayment(payment, 'capture');
    res.status(statusAfterProviderCall(payment, 200)).json({ status: payment.status });
  };

  refund = async (req, res) => {
    const payment = await withUseCaseSpan('payment.refund', async (span) => {
      const payment = await this.#refundPayment.execute({
        userId: req.user.id,
        paymentId: req.params.paymentId,
        idempotencyKey: req.get('Idempotency-Key'),
      });
      setPaymentAttributes(span, payment);
      return payment;
    });
    this.#logPayment(payment, 'refund');
    res.status(statusAfterProviderCall(payment, 200)).json(toResponse(payment));
  };

  // PATCH /authorize answers { token, status } only: the Front already knows the
  // payment, it only needs the token outcome. The token is echoed as sent.
  authorize = async (req, res) => {
    const { status, nextAction, payment, alreadyAuthorized } = await withUseCaseSpan(
      'payment.authorize',
      async (span) => {
        const result = await this.#authorizePayment.execute({
          token: req.body.token,
          cardDetails: req.body.cardDetails,
          idempotencyKey: req.get('Idempotency-Key'),
        });
        setPaymentAttributes(span, result.payment);
        span.setAttribute('payment.authorize_outcome', result.status);
        return result;
      },
    );
    if (!alreadyAuthorized) this.#logPayment(payment, 'authorize');
    res.status(AUTHORIZE_STATUS[status]).json({
      token: req.body.token,
      status,
      ...(nextAction ? { nextAction } : {}),
    });
  };
}

module.exports = { PaymentController, toResponse };
