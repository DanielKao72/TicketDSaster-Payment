// Same values as the `payment_status` enum in db/migrations.
const PaymentStatus = Object.freeze({
  INITIALIZED: 'INITIALIZED',
  PENDING: 'PENDING',
  AUTHORIZED: 'AUTHORIZED',
  CAPTURED: 'CAPTURED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
  VOID: 'VOID',
});

const PAYMENT_STATUSES = Object.freeze(Object.values(PaymentStatus));

// Main purchase flow: INITIALIZED -> AUTHORIZED -> CAPTURED, and INITIALIZED/AUTHORIZED -> VOID.
// Legacy states (PENDING, FAILED, REFUNDED) are preserved for backward compatibility.
const ALLOWED_TRANSITIONS = Object.freeze({
  [PaymentStatus.INITIALIZED]: [PaymentStatus.AUTHORIZED, PaymentStatus.VOID],
  [PaymentStatus.PENDING]: [PaymentStatus.AUTHORIZED, PaymentStatus.CAPTURED, PaymentStatus.FAILED],
  [PaymentStatus.AUTHORIZED]: [PaymentStatus.CAPTURED, PaymentStatus.FAILED, PaymentStatus.VOID],
  [PaymentStatus.CAPTURED]: [PaymentStatus.REFUNDED],
  [PaymentStatus.FAILED]: [],
  [PaymentStatus.REFUNDED]: [],
  [PaymentStatus.VOID]: [],
});

function canTransition(from, to) {
  return (ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

module.exports = { PaymentStatus, PAYMENT_STATUSES, ALLOWED_TRANSITIONS, canTransition };
