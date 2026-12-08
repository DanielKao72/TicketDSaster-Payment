// POST /init: a payment can exist before the buyer pays, as a token for the purchase
// session. It has no user, amount or currency yet, so those columns become nullable,
// and it records the token, the seats it covers and when it expires.
//
// VOID and the one-active-payment index that excludes it already come from
// 20261207000000 and 20261207000001 (PATCH /authorize).
//
// Required by Postgres when running ALTER TYPE ... ADD VALUE: this file runs without
// the wrapping transaction so the new enum value is committed on its own. Nothing in
// this migration uses 'INITIALIZED'.
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw("ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'INITIALIZED'");

  await knex.schema.alterTable('payments', (table) => {
    table.uuid('user_id').nullable().alter();
    table.bigInteger('amount').nullable().alter();
    table.specificType('currency', 'char(3)').nullable().alter();

    table.string('token', 64).unique().nullable();
    table.jsonb('event_seat_ids').nullable();
    table.timestamp('expires_at', { useTz: true }).nullable();
  });

  await knex.raw('ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amount_positive');
  await knex.raw(
    'ALTER TABLE payments ADD CONSTRAINT payments_amount_positive CHECK (amount IS NULL OR amount > 0)',
  );
};

exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amount_positive');
  await knex.raw('ALTER TABLE payments ADD CONSTRAINT payments_amount_positive CHECK (amount > 0)');

  await knex.schema.alterTable('payments', (table) => {
    table.dropColumn('expires_at');
    table.dropColumn('event_seat_ids');
    table.dropColumn('token');
    table.uuid('user_id').notNullable().alter();
    table.bigInteger('amount').notNullable().alter();
    table.specificType('currency', 'char(3)').notNullable().alter();
  });

  // Postgres cannot drop an enum value: 'INITIALIZED' stays a valid payment_status
  // after rolling back, which is harmless once no code writes it.
};
