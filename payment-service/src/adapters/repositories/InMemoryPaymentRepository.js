const { randomUUID } = require('node:crypto');
const { Payment } = require('../../core/domain/Payment');
const { PaymentStatus } = require('../../core/domain/PaymentStatus');
const { PaymentAlreadyExistsError } = require('../../core/domain/DomainErrors');
const { PaymentRepository } = require('../../ports/outbound/PaymentRepository');

const INACTIVE_STATUSES = new Set([PaymentStatus.FAILED, PaymentStatus.VOID]);
// Statuses the expiry sweep can still void.
const OPEN_STATUSES = new Set([
  PaymentStatus.INITIALIZED,
  PaymentStatus.PENDING,
  PaymentStatus.FAILED,
  PaymentStatus.AUTHORIZED,
]);

// In-memory Payment Store for tests and for running the service without Postgres
// (PAYMENT_STORE=memory). Data is lost on restart.
class InMemoryPaymentRepository extends PaymentRepository {
  // id -> snapshot
  #snapshots = new Map();

  // Synchronous up to the end, so the one-active-payment check is atomic.
  async save(payment) {
    const now = new Date();
    const snapshot = payment.toSnapshot();
    const previous = this.#snapshots.get(snapshot.id);

    if (!INACTIVE_STATUSES.has(snapshot.status)) {
      const active = [...this.#snapshots.values()].some(
        (s) =>
          s.id !== snapshot.id &&
          s.sessionId === snapshot.sessionId &&
          !INACTIVE_STATUSES.has(s.status),
      );
      if (active) throw new PaymentAlreadyExistsError(snapshot.sessionId);
    }

    const stored = {
      ...snapshot,
      transactions: snapshot.transactions.map((transaction) =>
        transaction.id ? transaction : { ...transaction, id: randomUUID(), createdAt: now },
      ),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    this.#snapshots.set(stored.id, stored);
    return Payment.fromPersistence(stored);
  }

  async discardPending(payment) {
    const stored = this.#snapshots.get(payment.id);
    if (!stored || stored.status !== PaymentStatus.PENDING || stored.transactions.length > 0) {
      return false;
    }
    this.#snapshots.delete(payment.id);
    return true;
  }

  async findById(id) {
    const snapshot = this.#snapshots.get(id);
    return snapshot ? Payment.fromPersistence(snapshot) : null;
  }

  async findBySessionId(sessionId) {
    // Map keeps insertion order, so the last match is the most recent payment.
    const snapshot = [...this.#snapshots.values()].findLast((s) => s.sessionId === sessionId);
    return snapshot ? Payment.fromPersistence(snapshot) : null;
  }

  async findByToken(token) {
    if (!token) return null;

    const snapshot = [...this.#snapshots.values()].find((s) => s.token === token);
    return snapshot ? Payment.fromPersistence(snapshot) : null;
  }

  async findByProviderReference(providerReference) {
    if (!providerReference) return null;

    const snapshot = [...this.#snapshots.values()].findLast((s) =>
      s.transactions.some((transaction) => transaction.providerReference === providerReference),
    );
    return snapshot ? Payment.fromPersistence(snapshot) : null;
  }

  async findExpired({ before, limit }) {
    return [...this.#snapshots.values()]
      .filter(
        (s) =>
          OPEN_STATUSES.has(s.status) &&
          s.expiresAt !== null &&
          Date.parse(s.expiresAt) <= before.getTime(),
      )
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
      .slice(0, limit)
      .map((s) => Payment.fromPersistence(s));
  }

  async pendingSummary() {
    const pending = [...this.#snapshots.values()].filter((s) => s.status === PaymentStatus.PENDING);
    const oldest = pending.reduce(
      (min, s) => (min === null || s.createdAt < min ? s.createdAt : min),
      null,
    );
    return { count: pending.length, oldestCreatedAt: oldest };
  }
}

module.exports = { InMemoryPaymentRepository };
