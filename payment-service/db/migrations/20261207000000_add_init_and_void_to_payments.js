// Required by Postgres when running ALTER TYPE ... ADD VALUE
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw("ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'INITIALIZED'");
  await knex.raw("ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'VOID'");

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
  await knex.raw('DROP INDEX IF EXISTS payments_one_active_per_session');
  await knex.raw(
    "CREATE UNIQUE INDEX payments_one_active_per_session ON payments (session_id) WHERE status NOT IN ('FAILED', 'VOID')",
  );
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS payments_one_active_per_session');
  await knex.raw(
    "CREATE UNIQUE INDEX payments_one_active_per_session ON payments (session_id) WHERE status <> 'FAILED'",
  );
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
};
