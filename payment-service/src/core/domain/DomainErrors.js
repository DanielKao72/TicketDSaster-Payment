class DomainError extends Error {
  constructor(message, code) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
  }
}

class InvalidMoneyError extends DomainError {
  constructor(message) {
    super(message, 'INVALID_MONEY');
  }
}

class InvalidPaymentTransitionError extends DomainError {
  constructor(from, to) {
    super(`Cannot transition payment from ${from} to ${to}`, 'INVALID_PAYMENT_TRANSITION');
    this.from = from;
    this.to = to;
  }
}

class PaymentNotFoundError extends DomainError {
  constructor() {
    super('Payment not found', 'PAYMENT_NOT_FOUND');
  }
}

class PaymentAlreadyExistsError extends DomainError {
  constructor(sessionId) {
    super(`Session ${sessionId} already has an active payment`, 'PAYMENT_ALREADY_EXISTS');
    this.sessionId = sessionId;
  }
}

class PaymentAccessDeniedError extends DomainError {
  constructor() {
    super('The payment belongs to another user', 'PAYMENT_ACCESS_DENIED');
  }
}

// The purchase session's deadline (expiresAt from POST /init) has passed: the token
// can no longer be issued, authorized or captured (C1, C6).
class SessionExpiredError extends DomainError {
  constructor() {
    super('The purchase session of this payment has expired', 'SESSION_EXPIRED');
  }
}

// Thrown by provider adapters on timeouts, network errors or provider 5xx.
class ProviderUnavailableError extends DomainError {
  constructor(message = 'The payment provider is unavailable') {
    super(message, 'PROVIDER_UNAVAILABLE');
  }
}

// Thrown by provider adapters when the provider refuses the request itself because
// of how this service or the provider account is set up (for example raw card data
// that the account is not allowed to send). It is neither a decline (the buyer's
// card was never judged) nor an outage, so it is not retried and does not trip the
// circuit breaker. `providerError` keeps a few safe fields for the log.
class ProviderRejectedRequestError extends DomainError {
  constructor(message = 'The payment provider rejected the request', providerError = {}) {
    super(message, 'PROVIDER_REJECTED_REQUEST');
    this.providerError = providerError;
  }
}

module.exports = {
  DomainError,
  InvalidMoneyError,
  InvalidPaymentTransitionError,
  PaymentNotFoundError,
  PaymentAlreadyExistsError,
  PaymentAccessDeniedError,
  SessionExpiredError,
  ProviderUnavailableError,
  ProviderRejectedRequestError,
};
