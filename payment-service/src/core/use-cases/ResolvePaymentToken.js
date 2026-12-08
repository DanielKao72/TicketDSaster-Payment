const { PaymentNotFoundError } = require('../domain/DomainErrors');

const TOKEN_PREFIX = 'pay_tok_';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolvePaymentToken(token) {
  const raw = typeof token === 'string' ? token : '';
  const paymentId = raw.startsWith(TOKEN_PREFIX) ? raw.slice(TOKEN_PREFIX.length) : raw;
  if (!UUID_PATTERN.test(paymentId)) throw new PaymentNotFoundError();
  return paymentId;
}

module.exports = { resolvePaymentToken };
