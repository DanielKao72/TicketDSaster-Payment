// Expiry sweep (C6): the service periodically voids the payments whose purchase
// session ended (expires_at in the past) and that are still open. This partial index
// keeps that lookup cheap: it only holds the open payments that have a deadline,
// which are few, instead of every payment ever made.
exports.up = async function up(knex) {
  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS payments_open_by_expiry
      ON payments (expires_at)
      WHERE expires_at IS NOT NULL
        AND status IN ('INITIALIZED', 'PENDING', 'FAILED', 'AUTHORIZED')
  `);
};

exports.down = async function down(knex) {
  await knex.schema.raw('DROP INDEX IF EXISTS payments_open_by_expiry');
};
