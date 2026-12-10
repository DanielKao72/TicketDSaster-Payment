// Stripe's test card numbers and the test PaymentMethods that stand for them
// (https://stripe.com/docs/testing). A test-mode account without raw card data APIs
// refuses every card number sent to it, test cards included, but it accepts these
// PaymentMethod ids. So in test mode the Stripe adapter sends the id instead of the
// number, and PATCH /authorize keeps taking cardDetails. Each PaymentMethod carries
// its own expiry and CVC: the ones the buyer typed are not used for these cards.
const TEST_PAYMENT_METHOD_BY_CARD = new Map([
  // Authorized
  ['4242424242424242', 'pm_card_visa'],
  ['4000056655665556', 'pm_card_visa_debit'],
  ['5555555555554444', 'pm_card_mastercard'],
  ['5200828282828210', 'pm_card_mastercard_debit'],
  ['378282246310005', 'pm_card_amex'],
  // Declined
  ['4000000000000002', 'pm_card_chargeDeclined'],
  ['4000000000009995', 'pm_card_chargeDeclinedInsufficientFunds'],
  ['4000000000009987', 'pm_card_chargeDeclinedLostCard'],
  ['4000000000009979', 'pm_card_chargeDeclinedStolenCard'],
  ['4000000000000069', 'pm_card_chargeDeclinedExpiredCard'],
  ['4000000000000127', 'pm_card_chargeDeclinedIncorrectCvc'],
  ['4000000000000119', 'pm_card_chargeDeclinedProcessingError'],
  // 3-D Secure required (PENDING with a nextAction)
  ['4000000000003220', 'pm_card_threeDSecure2Required'],
  ['4000000000003063', 'pm_card_threeDSecureRequired'],
]);

function testPaymentMethodFor(cardNumber) {
  return TEST_PAYMENT_METHOD_BY_CARD.get(cardNumber) ?? null;
}

module.exports = { testPaymentMethodFor, TEST_PAYMENT_METHOD_BY_CARD };
