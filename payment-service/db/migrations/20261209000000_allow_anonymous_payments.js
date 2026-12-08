// Issue #40: the purchase flow has no buyer account (C1: the buyer only gives a name
// and an email), so a payment issued by POST /init has no user. user_id becomes
// nullable; the payments created through POST /payments still carry the Fan's id.
//
// The triggers that keep user_id immutable and audit its changes compare with
// IS DISTINCT FROM, so they already handle NULL.
exports.up = async function up(knex) {
  await knex.schema.raw('ALTER TABLE payments ALTER COLUMN user_id DROP NOT NULL');
};

// Fails while any payment without a user exists: those cannot be given one back.
exports.down = async function down(knex) {
  await knex.schema.raw('ALTER TABLE payments ALTER COLUMN user_id SET NOT NULL');
};
