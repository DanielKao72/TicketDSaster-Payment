// PATCH /authorize (issue #38, ADR-006): VOID payments are closed like FAILED
// ones — they do not block a new payment for the Session, so the one-active-payment
// index excludes them too.
//
// Kept as its own migration on purpose: the 'VOID' enum value is added in
// 20261207000000, and Postgres forbids using a value added by ALTER TYPE ...
// ADD VALUE in the same transaction that added it. Each migration file runs in
// its own transaction, so the index can only reference 'VOID' from here on.
exports.up = async function up(knex) {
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
};
