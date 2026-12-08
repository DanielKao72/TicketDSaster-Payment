const { randomUUID, randomBytes } = require('node:crypto');
const { createMoney } = require('./Money');
const { PaymentStatus, canTransition } = require('./PaymentStatus');
const { TransactionType, TransactionStatus, createTransaction } = require('./Transaction');
const { InvalidPaymentTransitionError } = require('./DomainErrors');

function normalizeSeats(seatIds) {
  return [...seatIds].map(String).sort();
}

// Aggregate root. Status transitions only happen through its methods, and each one
// records the Transaction (provider operation) that caused it.
class Payment {
  #status;
  #declineReason;
  #transactions;
  #authorizeAttempts;
  #authorizeAttemptsWindowStartedAt;

  constructor({
    id,
    sessionId,
    userId = null,
    amount = null,
    currency = null,
    token = null,
    eventSeatIds = null,
    expiresAt = null,
    status,
    declineReason = null,
    transactions = [],
    authorizeAttempts = 0,
    authorizeAttemptsWindowStartedAt = null,
    createdAt,
    updatedAt,
  }) {
    if (amount !== null || currency !== null) {
      const money = createMoney(amount, currency);
      this.amount = money.amount;
      this.currency = money.currency;
    } else {
      this.amount = null;
      this.currency = null;
    }

    this.id = id;
    this.sessionId = sessionId;
    this.userId = userId;
    this.token = token;
    this.eventSeatIds = Array.isArray(eventSeatIds) ? normalizeSeats(eventSeatIds) : null;
    this.expiresAt = expiresAt ? new Date(expiresAt).toISOString() : null;
    this.#status = status;
    this.#declineReason = declineReason;
    this.#transactions = [...transactions];
    this.#authorizeAttempts = authorizeAttempts;
    this.#authorizeAttemptsWindowStartedAt = authorizeAttemptsWindowStartedAt
      ? new Date(authorizeAttemptsWindowStartedAt)
      : null;
    this.createdAt = createdAt;
    this.updatedAt = updatedAt;
  }

  static create({ sessionId, userId, amount, currency }) {
    return new Payment({
      id: randomUUID(),
      sessionId,
      userId,
      amount,
      currency,
      status: PaymentStatus.PENDING,
    });
  }

  static init({ purchaseId, eventSeatIds, expiresAt, amount = null, currency = null }) {
    return new Payment({
      id: randomUUID(),
      sessionId: purchaseId,
      userId: null,
      amount,
      currency,
      token: `ptok_${randomBytes(24).toString('hex')}`,
      eventSeatIds,
      expiresAt,
      status: PaymentStatus.INITIALIZED,
    });
  }

  static fromPersistence(snapshot) {
    return new Payment(snapshot);
  }

  get status() {
    return this.#status;
  }

  get isVoid() {
    return this.#status === PaymentStatus.VOID;
  }

  get declineReason() {
    return this.#declineReason;
  }

  // Authorization attempts counted by PATCH /authorize (ADR-006): how many times
  // the buyer tried to authorize this payment in the current window, and when that
  // window started. Attempts through POST /payments do not count: that endpoint
  // authorizes once at creation, it is not the Front's retry flow.
  get authorizeAttempts() {
    return this.#authorizeAttempts;
  }

  get authorizeAttemptsWindowStartedAt() {
    return this.#authorizeAttemptsWindowStartedAt;
  }

  get transactions() {
    return [...this.#transactions];
  }

  hasSameSeats(seatIds) {
    if (!this.eventSeatIds) return false;
    const incoming = normalizeSeats(seatIds);
    if (incoming.length !== this.eventSeatIds.length) return false;
    return incoming.every((id, idx) => id === this.eventSeatIds[idx]);
  }

  // Provider reference of the successful charge; capture and refund act on it.
  get chargeReference() {
    const charge = this.#transactions.findLast(
      (t) => t.type === TransactionType.CHARGE && t.status === TransactionStatus.SUCCEEDED,
    );
    return charge?.providerReference ?? null;
  }

  // Lets use cases reject an invalid operation before calling the provider.
  assertCanTransitionTo(next) {
    if (!canTransition(this.#status, next)) {
      throw new InvalidPaymentTransitionError(this.#status, next);
    }
  }

  authorize(providerReference) {
    this.#transitionTo(PaymentStatus.AUTHORIZED);
    this.#record(TransactionType.CHARGE, TransactionStatus.SUCCEEDED, providerReference);
  }

  capture(providerReference) {
    this.#transitionTo(PaymentStatus.CAPTURED);
    this.#record(TransactionType.CAPTURE, TransactionStatus.SUCCEEDED, providerReference);
  }

  // A declined charge (from PENDING) or a declined capture (from AUTHORIZED).
  fail(declineReason, providerReference) {
    const type =
      this.#status === PaymentStatus.AUTHORIZED ? TransactionType.CAPTURE : TransactionType.CHARGE;
    this.#transitionTo(PaymentStatus.FAILED);
    this.#declineReason = declineReason ?? null;
    this.#record(type, TransactionStatus.FAILED, providerReference);
  }

  refund(providerReference) {
    this.#transitionTo(PaymentStatus.REFUNDED);
    this.#record(TransactionType.REFUND, TransactionStatus.SUCCEEDED, providerReference);
  }

  // Counts one authorization attempt (PATCH /authorize) in the current window. The
  // window starts at the first counted attempt; once it expires, the next attempt
  // opens a new one. Returns the new count. Call it before the provider call: if
  // the provider is unavailable the use case saves nothing, so the attempt is not
  // counted.
  recordAuthorizationAttempt({ now, windowMs }) {
    const startedAt = this.#authorizeAttemptsWindowStartedAt;
    if (!startedAt || now.getTime() - startedAt.getTime() >= windowMs) {
      this.#authorizeAttempts = 0;
      this.#authorizeAttemptsWindowStartedAt = now;
    }
    this.#authorizeAttempts += 1;
    return this.#authorizeAttempts;
  }

  // A declined authorization attempt (PATCH /authorize). The token is kept so the
  // buyer can try another card: the payment stays FAILED (or becomes FAILED from
  // PENDING) and the decline is recorded as a failed CHARGE transaction. When the
  // counted attempts reach maxAttempts, the token is VOID instead and can no longer
  // be authorized or captured.
  declineAuthorizationAttempt(declineReason, providerReference, maxAttempts) {
    this.#declineReason = declineReason ?? null;
    this.#record(TransactionType.CHARGE, TransactionStatus.FAILED, providerReference);
    if (this.#authorizeAttempts >= maxAttempts) {
      this.#transitionTo(PaymentStatus.VOID);
    } else if (this.#status === PaymentStatus.PENDING) {
      this.#transitionTo(PaymentStatus.FAILED);
    }
    // Already FAILED: it stays FAILED, still retryable through PATCH /authorize.
  }

  // Voids the token without calling the provider: the attempt limit was already
  // reached before this attempt started (PATCH /authorize), or POST /init replaced
  // it. INITIALIZED, PENDING, AUTHORIZED and FAILED can void (PaymentStatus.js).
  void() {
    this.#transitionTo(PaymentStatus.VOID);
  }

  // The provider declined the refund: the payment stays CAPTURED.
  declineRefund(declineReason, providerReference) {
    this.assertCanTransitionTo(PaymentStatus.REFUNDED);
    this.#declineReason = declineReason ?? null;
    this.#record(TransactionType.REFUND, TransactionStatus.FAILED, providerReference);
  }

  // The provider will report the result later (webhook); the status does not change yet.
  awaitProviderResult(type, providerReference) {
    this.#record(type, TransactionStatus.PENDING, providerReference);
  }

  toSnapshot() {
    return {
      id: this.id,
      sessionId: this.sessionId,
      userId: this.userId,
      amount: this.amount,
      currency: this.currency,
      token: this.token,
      eventSeatIds: this.eventSeatIds ? [...this.eventSeatIds] : null,
      expiresAt: this.expiresAt,
      status: this.#status,
      declineReason: this.#declineReason,
      transactions: this.transactions,
      authorizeAttempts: this.#authorizeAttempts,
      authorizeAttemptsWindowStartedAt: this.#authorizeAttemptsWindowStartedAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  #transitionTo(next) {
    this.assertCanTransitionTo(next);
    this.#status = next;
  }

  #record(type, status, providerReference) {
    this.#transactions.push(
      createTransaction({ type, status, amount: this.amount, providerReference }),
    );
  }
}

module.exports = { Payment };
