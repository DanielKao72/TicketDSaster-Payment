// PATCH /authorize (issue #38, ADR-006): the attempt counter lives on the payment,
// and VOID joins the payment_status enum as a terminal state.
//
// - authorize_attempts counts the Front's authorization attempts on the token in
//   the current window; authorize_attempts_window_started_at opens that window at
//   the first counted attempt. Attempts through POST /payments do not count.
//
// The index change that uses the new 'VOID' value lives in the follow-up migration
// 20261207000001, and this file runs with transaction: false (see below) so the
// enum value is committed before that migration references it.
// Postgres forbids using a value added by ALTER TYPE ... ADD VALUE in the same
// transaction that added it, and knex runs a whole migrate:latest batch inside one
// wrapping transaction — so splitting the index into a second migration file was
// not enough. With transaction: false on this file, knex drops the wrapping
// transaction: this migration commits the new enum value on its own, and the
// follow-up migration (20261207000001) runs in its own transaction, where it can
// reference 'VOID' safely.
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.schema.raw(`ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'VOID'`);

  await knex.schema.alterTable('payments', (table) => {
    table.integer('authorize_attempts').notNullable().defaultTo(0);
    table.timestamp('authorize_attempts_window_started_at', { useTz: true });
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('payments', (table) => {
    table.dropColumn('authorize_attempts_window_started_at');
    table.dropColumn('authorize_attempts');
  });

  // Postgres cannot drop an enum value: 'VOID' stays a valid payment_status even
  // after rolling back. That is harmless — no code writes it once this migration
  // is rolled back.
};
