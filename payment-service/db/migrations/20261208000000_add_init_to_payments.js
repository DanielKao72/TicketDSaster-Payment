// POST /init: a payment exists from the start of the purchase session, as the token
// the Front later authorizes (PATCH /authorize). It records the token, the seats it
// covers and when it expires, and starts in the new INITIALIZED status. When /init
// replaces an AUTHORIZED token, the provider releases the hold and that release is
// recorded as a VOID transaction.
//
// The payment's user, amount and currency stay NOT NULL: Booking forwards the buyer's
// JWT and sends the amount on /init. VOID as a payment status and the one-active-
// payment index that excludes it come from 20261207000000 and 20261207000001.
//
// Postgres forbids using a value added by ALTER TYPE ... ADD VALUE in the same
// transaction that added it, so this file runs without the wrapping transaction
// (as 20261207000000 does). Nothing in this migration uses the new values.
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.schema.raw(`ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'INITIALIZED'`);
  await knex.schema.raw(`ALTER TYPE transaction_type ADD VALUE IF NOT EXISTS 'VOID'`);

  await knex.schema.alterTable('payments', (table) => {
    table.string('token', 64).unique();
    table.jsonb('event_seat_ids');
    table.timestamp('expires_at', { useTz: true });
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('payments', (table) => {
    table.dropColumn('expires_at');
    table.dropColumn('event_seat_ids');
    table.dropColumn('token');
  });

  // Postgres cannot drop an enum value: 'INITIALIZED' and the 'VOID' transaction type
  // stay valid after rolling back, which is harmless once no code writes them.
};
