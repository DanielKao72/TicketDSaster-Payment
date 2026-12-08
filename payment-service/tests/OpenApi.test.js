const { test } = require('node:test');
const assert = require('node:assert');
const { buildOpenApiSpec } = require('../src/infrastructure/express/OpenApi');
const config = require('../src/infrastructure/config');

test('OpenAPI spec documents GET /health', () => {
  const spec = buildOpenApiSpec();

  assert.ok(spec.paths['/health'].get);
});

test('OpenAPI spec version matches the app version', () => {
  const spec = buildOpenApiSpec();

  assert.strictEqual(spec.info.version, config.appVersion);
});

test('OpenAPI spec documents the payment routes', () => {
  const { paths, components } = buildOpenApiSpec();

  assert.ok(paths['/payments'].post);
  assert.ok(paths['/payments'].get);
  assert.ok(paths['/payments/{paymentId}'].get);
  assert.ok(paths['/payments/{paymentId}/capture'].post);
  assert.ok(paths['/payments/{paymentId}/refund'].post);
  assert.ok(paths['/authorize'].patch);
  assert.ok(components.schemas.AuthorizeRequest);
  assert.ok(components.schemas.AuthorizeResponse);
  assert.ok(paths['/webhooks/payments'].post);
  assert.ok(components.securitySchemes.bearerAuth);
  assert.ok(components.schemas.Payment);
});

test('OpenAPI Error schema carries the trace id', () => {
  const { components } = buildOpenApiSpec();

  assert.ok(components.schemas.Error.properties.error.properties.traceId);
});

test('OpenAPI responses declare the traceresponse and X-Trace-Id headers', () => {
  const { paths, components } = buildOpenApiSpec();

  assert.ok(components.headers.Traceresponse);
  assert.ok(components.headers.XTraceId);
  const expected = {
    traceresponse: { $ref: '#/components/headers/Traceresponse' },
    'X-Trace-Id': { $ref: '#/components/headers/XTraceId' },
  };
  assert.deepStrictEqual(components.responses.Payment.headers, expected);
  assert.deepStrictEqual(components.responses.Error.headers, expected);
  assert.deepStrictEqual(paths['/health'].get.responses['200'].headers, expected);
  assert.deepStrictEqual(paths['/webhooks/payments'].post.responses['200'].headers, expected);
});
