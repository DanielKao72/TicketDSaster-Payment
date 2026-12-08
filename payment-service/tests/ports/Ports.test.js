const { test } = require('node:test');
const assert = require('node:assert');
const { PaymentRepository } = require('../../src/ports/outbound/PaymentRepository');
const { PaymentProvider } = require('../../src/ports/outbound/PaymentProvider');
const { IdempotencyStore } = require('../../src/ports/outbound/IdempotencyStore');
const { ProcessedEventStore } = require('../../src/ports/outbound/ProcessedEventStore');
const { WebhookAdapter } = require('../../src/ports/outbound/WebhookAdapter');

const PORTS = [
  PaymentRepository,
  PaymentProvider,
  IdempotencyStore,
  ProcessedEventStore,
  WebhookAdapter,
];

test('ports are abstract and cannot be instantiated', () => {
  for (const Port of PORTS) {
    assert.throws(() => new Port(), { name: 'TypeError', message: /is abstract/ });
  }
});

test('an adapter missing port methods fails when it is created', () => {
  class IncompletePaymentRepository extends PaymentRepository {
    async save(payment) {
      return payment;
    }
  }

  assert.throws(() => new IncompletePaymentRepository(), {
    name: 'TypeError',
    message:
      'IncompletePaymentRepository must implement PaymentRepository: discardPending, findById, findBySessionId, findByToken, findByProviderReference, findExpired, pendingSummary',
  });
});

test('a complete adapter can be created and is an instance of its port', () => {
  class MapIdempotencyStore extends IdempotencyStore {
    #records = new Map();

    async claim({ key, requestHash }) {
      if (this.#records.has(key)) return this.#records.get(key);
      this.#records.set(key, { key, requestHash });
      return null;
    }

    async complete(key, response) {
      Object.assign(this.#records.get(key), response);
    }

    async release(key) {
      this.#records.delete(key);
    }
  }

  const store = new MapIdempotencyStore();

  assert.ok(store instanceof IdempotencyStore);
});
