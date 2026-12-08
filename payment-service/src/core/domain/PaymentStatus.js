// Same values as the `payment_status` enum in db/migrations.
const PaymentStatus = Object.freeze({
  // POST /init issued a token for the purchase session; no card has been tried yet.
  INITIALIZED: 'INITIALIZED',
  PENDING: 'PENDING',
  AUTHORIZED: 'AUTHORIZED',
  CAPTURED: 'CAPTURED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
  // The token can no longer be authorized or captured: the authorization attempt
  // limit (PATCH /authorize) was reached, POST /init replaced it, or its purchase
  // session expired. VOID is terminal (FAILED is not: a declined token can still be
  // authorized with another card).
  VOID: 'VOID',
});

const PAYMENT_STATUSES = Object.freeze(Object.values(PaymentStatus));

// Purchase flow: INITIALIZED -> AUTHORIZED -> CAPTURED, and INITIALIZED/AUTHORIZED -> VOID.
// REFUNDED and VOID are terminal.
const ALLOWED_TRANSITIONS = Object.freeze({
  // PATCH /authorize on a fresh token: authorized, captured at once, declined (the
  // token stays retryable as FAILED) or replaced by POST /init.
  [PaymentStatus.INITIALIZED]: [
    PaymentStatus.AUTHORIZED,
    PaymentStatus.CAPTURED,
    PaymentStatus.FAILED,
    PaymentStatus.VOID,
  ],
  [PaymentStatus.PENDING]: [
    PaymentStatus.AUTHORIZED,
    PaymentStatus.CAPTURED,
    PaymentStatus.FAILED,
    PaymentStatus.VOID,
  ],
  // AUTHORIZED -> VOID only after the provider released the hold (Payment.voidAuthorization).
  [PaymentStatus.AUTHORIZED]: [PaymentStatus.CAPTURED, PaymentStatus.FAILED, PaymentStatus.VOID],
  [PaymentStatus.CAPTURED]: [PaymentStatus.REFUNDED],
  // A declined payment keeps its token: PATCH /authorize may authorize it again
  // with another card, or void it when the attempt limit is reached.
  [PaymentStatus.FAILED]: [PaymentStatus.AUTHORIZED, PaymentStatus.VOID],
  [PaymentStatus.REFUNDED]: [],
  [PaymentStatus.VOID]: [],
});

function canTransition(from, to) {
  return (ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

module.exports = { PaymentStatus, PAYMENT_STATUSES, ALLOWED_TRANSITIONS, canTransition };
