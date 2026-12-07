// PATCH /authorize (issue #38, ADR-006): the attempt counter lives on the payment,
// and VOID joins the payment_status enum as a terminal state.
//
// - authorize_attempts counts the Front's authorization attempts on the token in
//   the current window; authorize_attempts_window_started_at opens that window at
//   the first counted attempt. Attempts through POST /payments do not count.
// - VOID payments are closed like FAILED ones: they do not block a new payment for
//   the Session, so the one-active-payment index excludes them too.
exports.up = async function up(knex) {
  await knex.schema.raw(`ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'VOID'`);

  await knex.schema.alterTable('payments', (table) => {
    table.integer('authorize_attempts').notNullable().defaultTo(0);
    table.timestamp('authorize_attempts_window_started_at', { useTz: true });
  });

  await knex.schema.raw('DROP INDEX IF EXISTS payments_one_active_per_session');
  await knex.schema.raw(`
    CREATE UNIQUE INDEX payments_one_active_per_session
      ON payments (session_id)
      WHERE status NOT IN ('FAILED', 'VOID')
  `);
};

exports.down = async function down(knex) {
  await knex.schema.raw('DROP INDEX IF EXISTS payments_one_active_per_session');
  await knex.schema.raw(`
    CREATE UNIQUE INDEX payments_one_active_per_session
      ON payments (session_id)
      WHERE status <> 'FAILED'
  `);

  await knex.schema.alterTable('payments', (table) => {
    table.dropColumn('authorize_attempts_window_started_at');
    table.dropColumn('authorize_attempts');
  });

  // Postgres cannot drop an enum value: 'VOID' stays a valid payment_status even
  // after rolling back. That is harmless — no code writes it once this migration
  // is rolled back.
};
