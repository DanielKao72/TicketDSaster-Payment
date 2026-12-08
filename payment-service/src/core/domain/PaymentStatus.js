// Same values as the `payment_status` enum in db/migrations.
const PaymentStatus = Object.freeze({
  PENDING: 'PENDING',
  AUTHORIZED: 'AUTHORIZED',
  CAPTURED: 'CAPTURED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
  // The authorization attempt limit (PATCH /authorize) was reached: the token can
  // no longer be authorized or captured. VOID is terminal, like FAILED.
  VOID: 'VOID',
});

const PAYMENT_STATUSES = Object.freeze(Object.values(PaymentStatus));

// FAILED, REFUNDED and VOID are terminal.
const ALLOWED_TRANSITIONS = Object.freeze({
  [PaymentStatus.PENDING]: [
    PaymentStatus.AUTHORIZED,
    PaymentStatus.CAPTURED,
    PaymentStatus.FAILED,
    PaymentStatus.VOID,
  ],
  [PaymentStatus.AUTHORIZED]: [PaymentStatus.CAPTURED, PaymentStatus.FAILED],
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
