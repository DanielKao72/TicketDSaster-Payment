const { Router } = require('express');
const { z } = require('zod');
const { jwtAuth } = require('../middlewares/JwtAuth');
const { requireRole } = require('../middlewares/RequireRole');
const { validate } = require('../middlewares/Validate');
const { idempotency } = require('../middlewares/Idempotency');
const { asyncHandler } = require('../middlewares/AsyncHandler');

const paymentIdParams = z.object({ paymentId: z.string().uuid() });

// strict(): unknown fields are rejected, so card data can never slip into the body.
const createPaymentBody = z
  .object({
    sessionId: z.string().uuid(),
    amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    currency: z.string().regex(/^[A-Z]{3}$/, 'must be an ISO 4217 code (e.g. MXN)'),
    paymentMethodToken: z.string().min(1).max(255),
  })
  .strict();

const sessionQuery = z.object({ sessionId: z.string().uuid() });

// POST /init body: the purchase session (Booking's purchaseId, used as the Session
// id), the seats it covers, when it expires and what the buyer will be charged.
const initPaymentBody = z
  .object({
    purchaseId: z.string().uuid(),
    expiresAt: z.string().datetime({ offset: true }),
    eventSeatIds: z.array(z.string().min(1)).min(1),
    amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    currency: z.string().regex(/^[A-Z]{3}$/, 'must be an ISO 4217 code (e.g. MXN)'),
  })
  .strict();

const captureByTokenBody = z
  .object({
    token: z.string().min(1).max(255),
  })
  .strict();

// PATCH /authorize body (issue #38, booking-payment-expectations.yml): the payment
// token and the buyer's card. The card fields are Payment's to define (#63); only
// the shape is validated here — the raw number/expiry/cvv are serialized into a
// provider token by the provider adapter and are never stored or logged.
const authorizePaymentBody = z
  .object({
    token: z.string().min(1).max(255),
    cardDetails: z
      .object({
        number: z.string().regex(/^\d{13,19}$/, 'must be the card number digits'),
        expiry: z.string().regex(/^\d{2}\/\d{2}$/, 'must be MM/YY'),
        cvv: z.string().regex(/^\d{3,4}$/, 'must be the 3-4 digit CVV'),
      })
      .strict(),
  })
  .strict();

/**
 * @openapi
 * components:
 *   securitySchemes:
 *     bearerAuth:
 *       type: http
 *       scheme: bearer
 *       bearerFormat: JWT
 *       description: >
 *         JWT issued by the Auth Service, forwarded by the Booking Service. Only the Fan
 *         endpoints use it (POST /payments, GET /payments, refund). The purchase flow has no
 *         buyer account (issue #40): POST /init, PATCH /capture and POST
 *         /payments/{paymentId}/capture are internal (reachable only inside the tailnet)
 *         and PATCH /authorize is authenticated by the payment token.
 *   parameters:
 *     IdempotencyKey:
 *       name: Idempotency-Key
 *       in: header
 *       required: true
 *       description: >
 *         Unique key per operation (up to 255 characters). Retrying with the same key and
 *         body replays the original response (header `Idempotent-Replayed: true`) and never
 *         charges twice; the same key with a different body is a 409.
 *       schema:
 *         type: string
 *     PaymentId:
 *       name: paymentId
 *       in: path
 *       required: true
 *       schema:
 *         type: string
 *         format: uuid
 *   schemas:
 *     Payment:
 *       type: object
 *       properties:
 *         id: { type: string, format: uuid }
 *         sessionId: { type: string, format: uuid }
 *         userId:
 *           type: string
 *           format: uuid
 *           nullable: true
 *           description: The Fan who created it; null for a purchase-flow payment (anonymous buyer)
 *         amount:
 *           type: integer
 *           description: Minor units (cents)
 *           example: 150000
 *         currency: { type: string, example: MXN }
 *         status:
 *           type: string
 *           enum: [INITIALIZED, PENDING, AUTHORIZED, CAPTURED, FAILED, REFUNDED, VOID]
 *         declineReason:
 *           type: string
 *           description: Only when the provider declined the last operation
 *           example: card_declined
 *         createdAt: { type: string, format: date-time }
 *         updatedAt: { type: string, format: date-time }
 *     Error:
 *       type: object
 *       properties:
 *         error:
 *           type: object
 *           properties:
 *             code: { type: string, example: INVALID_PAYMENT_TRANSITION }
 *             message: { type: string }
 *             traceId:
 *               type: string
 *               description: >
 *                 W3C trace id of the request, the same id the response carries
 *                 in the `traceresponse` / `X-Trace-Id` headers. Quote it in bug
 *                 reports so the trace can be found in Tempo. Only present when
 *                 tracing is enabled.
 *               example: 4bf92f3577b34da6a3ce929d0e0e4736
 *     AuthorizeRequest:
 *       type: object
 *       required: [token, cardDetails]
 *       properties:
 *         token:
 *           type: string
 *           description: The payment token from POST /init (`pay_tok_` + 43 random characters)
 *           example: pay_tok_Xq3v0bP9cJ2mT7wK4yR8sN1aD6fH5gL0zE2uI9oQ3tY
 *         cardDetails:
 *           type: object
 *           description: >
 *             The buyer's card. It is serialized into a provider token by the provider
 *             adapter and is never stored or logged. With a Stripe test key, Stripe's
 *             test cards (4242424242424242 authorizes, 4000000000000002 is declined,
 *             4000000000003220 needs 3-D Secure) go as their test PaymentMethods, so
 *             their expiry and CVV are not checked; any other number is sent as is.
 *           required: [number, expiry, cvv]
 *           properties:
 *             number: { type: string, example: '4242424242424242' }
 *             expiry: { type: string, example: '12/30' }
 *             cvv: { type: string, example: '123' }
 *     AuthorizeResponse:
 *       type: object
 *       required: [token, status]
 *       properties:
 *         token:
 *           type: string
 *           description: The token as sent
 *           example: pay_tok_Xq3v0bP9cJ2mT7wK4yR8sN1aD6fH5gL0zE2uI9oQ3tY
 *         status:
 *           type: string
 *           enum: [AUTHORIZED, DECLINED, VOID, PENDING, CAPTURED]
 *           description: >
 *             AUTHORIZED: authorized now or by an earlier call. DECLINED: the card was
 *             declined, the token is kept and can be authorized again. VOID: the attempt
 *             limit was reached, the token can no longer be authorized or captured.
 *             PENDING/CAPTURED are the provider's asynchronous/one-step answers.
 *         nextAction:
 *           type: object
 *           description: Only with a 202, while the customer still has to act (e.g. 3-D Secure)
 *   headers:
 *     Traceresponse:
 *       description: >
 *         W3C Trace Context Level 2 (`00-<trace-id>-<span-id>-<flags>`), the
 *         trace this response belongs to.
 *       schema:
 *         type: string
 *         example: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
 *     XTraceId:
 *       description: Trace id of the request, for bug reports.
 *       schema:
 *         type: string
 *         example: 4bf92f3577b34da6a3ce929d0e0e4736
 *   responses:
 *     Payment:
 *       description: The payment
 *       headers:
 *         traceresponse: { $ref: '#/components/headers/Traceresponse' }
 *         X-Trace-Id: { $ref: '#/components/headers/XTraceId' }
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/Payment' }
 *     Declined:
 *       description: The provider declined the operation (see `declineReason`)
 *       headers:
 *         traceresponse: { $ref: '#/components/headers/Traceresponse' }
 *         X-Trace-Id: { $ref: '#/components/headers/XTraceId' }
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/Payment' }
 *     Pending:
 *       description: Accepted; the provider will report the result later
 *       headers:
 *         traceresponse: { $ref: '#/components/headers/Traceresponse' }
 *         X-Trace-Id: { $ref: '#/components/headers/XTraceId' }
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/Payment' }
 *     Error:
 *       description: Error
 *       headers:
 *         traceresponse: { $ref: '#/components/headers/Traceresponse' }
 *         X-Trace-Id: { $ref: '#/components/headers/XTraceId' }
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/Error' }
 */
function buildPaymentRoutes({ paymentController, idempotencyStore, jwtConfig }) {
  const router = Router();
  const fanOnly = [jwtAuth(jwtConfig), requireRole('Fan')];
  const once = idempotency(idempotencyStore);

  /**
   * @openapi
   * /payments:
   *   post:
   *     summary: Create a payment for a Session and authorize it with the provider
   *     description: >
   *       Mock provider test tokens for `paymentMethodToken`: `tok_decline` is declined
   *       (422) and `tok_provider_error` simulates a provider outage (502); any other
   *       value is authorized.
   *     tags: [Payments]
   *     security: [{ bearerAuth: [] }]
   *     parameters:
   *       - $ref: '#/components/parameters/IdempotencyKey'
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             additionalProperties: false
   *             required: [sessionId, amount, currency, paymentMethodToken]
   *             properties:
   *               sessionId: { type: string, format: uuid }
   *               amount: { type: integer, minimum: 1, example: 150000 }
   *               currency: { type: string, example: MXN }
   *               paymentMethodToken: { type: string, example: tok_visa }
   *     responses:
   *       201: { $ref: '#/components/responses/Payment' }
   *       202: { $ref: '#/components/responses/Pending' }
   *       400: { $ref: '#/components/responses/Error' }
   *       401: { $ref: '#/components/responses/Error' }
   *       403: { $ref: '#/components/responses/Error' }
   *       409:
   *         description: The Session already has an active payment, or Idempotency-Key conflict
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Error' }
   *       422: { $ref: '#/components/responses/Declined' }
   *       502: { $ref: '#/components/responses/Error' }
   *   get:
   *     summary: Get the most recent payment of a Session
   *     tags: [Payments]
   *     security: [{ bearerAuth: [] }]
   *     parameters:
   *       - name: sessionId
   *         in: query
   *         required: true
   *         schema: { type: string, format: uuid }
   *     responses:
   *       200: { $ref: '#/components/responses/Payment' }
   *       400: { $ref: '#/components/responses/Error' }
   *       401: { $ref: '#/components/responses/Error' }
   *       403: { $ref: '#/components/responses/Error' }
   *       404: { $ref: '#/components/responses/Error' }
   */
  router.post(
    '/payments',
    ...fanOnly,
    validate({ body: createPaymentBody }),
    once,
    asyncHandler(paymentController.create),
  );

  /**
   * @openapi
   * /authorize:
   *   patch:
   *     summary: Authorize a payment with the buyer's card, counting attempts per token
   *     description: >
   *       Called by the Front, from the browser, with the payment token and the buyer's card
   *       (ADR-004, ADR-006). There is no JWT: the buyer is anonymous and the token POST /init
   *       issued is the credential (issue #40); an unknown token is a 404. Browsers need
   *       their origin in CORS_ALLOWED_ORIGINS.
   *       A declined card keeps the token, so the buyer can try another card: each attempt
   *       uses a new Idempotency-Key and counts toward the limit (AUTHORIZE_MAX_ATTEMPTS,
   *       default 3, within AUTHORIZE_WINDOW_MS, default 10 minutes). At the limit the
   *       token becomes VOID. A network retry with the same key replays the original
   *       response and never counts again. Mock provider test cards: `4000000000000002`
   *       is declined, any other card authorizes.
   *     tags: [Payments]
   *     security: []
   *     parameters:
   *       - $ref: '#/components/parameters/IdempotencyKey'
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema: { $ref: '#/components/schemas/AuthorizeRequest' }
   *     responses:
   *       200:
   *         description: Payment authorized, now or by an earlier call
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/AuthorizeResponse' }
   *       202:
   *         description: Accepted; the provider will report the result later (e.g. 3-D Secure)
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/AuthorizeResponse' }
   *       400:
   *         description: Card declined (status DECLINED), or invalid body
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/AuthorizeResponse' }
   *       404:
   *         description: No payment has this token
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Error' }
   *       409:
   *         description: >
   *           The payment cannot be authorized (e.g. already captured or refunded), its
   *           purchase session expired (SESSION_EXPIRED; the token becomes VOID), or
   *           Idempotency-Key conflict
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Error' }
   *       429:
   *         description: Attempt limit reached; the token is VOID
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/AuthorizeResponse' }
   *       502:
   *         description: >
   *           The provider failed or timed out (PROVIDER_UNAVAILABLE), or it refused the
   *           request because of the provider account's setup, for example raw card data
   *           it may not receive (PROVIDER_REJECTED_REQUEST). Neither counts as an attempt.
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Error' }
   */
  router.patch(
    '/authorize',
    validate({ body: authorizePaymentBody }),
    once,
    asyncHandler(paymentController.authorize),
  );
  router.get(
    '/payments',
    ...fanOnly,
    validate({ query: sessionQuery }),
    asyncHandler(paymentController.getBySession),
  );

  /**
   * @openapi
   * /payments/{paymentId}:
   *   get:
   *     summary: Get a payment
   *     tags: [Payments]
   *     security: [{ bearerAuth: [] }]
   *     parameters:
   *       - $ref: '#/components/parameters/PaymentId'
   *     responses:
   *       200: { $ref: '#/components/responses/Payment' }
   *       400: { $ref: '#/components/responses/Error' }
   *       401: { $ref: '#/components/responses/Error' }
   *       403: { $ref: '#/components/responses/Error' }
   *       404: { $ref: '#/components/responses/Error' }
   */
  router.get(
    '/payments/:paymentId',
    ...fanOnly,
    validate({ params: paymentIdParams }),
    asyncHandler(paymentController.getById),
  );

  /**
   * @openapi
   * /payments/{paymentId}/capture:
   *   post:
   *     summary: Capture an AUTHORIZED payment
   *     description: >
   *       Booking calls it once the seats are confirmed. Internal: it takes no credential and
   *       must be reachable only inside the tailnet, never from the Front (issue #40).
   *     tags: [Payments]
   *     security: []
   *     parameters:
   *       - $ref: '#/components/parameters/PaymentId'
   *       - $ref: '#/components/parameters/IdempotencyKey'
   *     responses:
   *       200: { $ref: '#/components/responses/Payment' }
   *       202: { $ref: '#/components/responses/Pending' }
   *       400: { $ref: '#/components/responses/Error' }
   *       404: { $ref: '#/components/responses/Error' }
   *       409:
   *         description: The payment is not AUTHORIZED, or Idempotency-Key conflict
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Error' }
   *       422: { $ref: '#/components/responses/Declined' }
   *       502: { $ref: '#/components/responses/Error' }
   */
  router.post(
    '/payments/:paymentId/capture',
    validate({ params: paymentIdParams }),
    once,
    asyncHandler(paymentController.capture),
  );

  /**
   * @openapi
   * /payments/{paymentId}/refund:
   *   post:
   *     summary: Refund the full amount of a CAPTURED payment
   *     tags: [Payments]
   *     security: [{ bearerAuth: [] }]
   *     parameters:
   *       - $ref: '#/components/parameters/PaymentId'
   *       - $ref: '#/components/parameters/IdempotencyKey'
   *     responses:
   *       200: { $ref: '#/components/responses/Payment' }
   *       202: { $ref: '#/components/responses/Pending' }
   *       400: { $ref: '#/components/responses/Error' }
   *       401: { $ref: '#/components/responses/Error' }
   *       403: { $ref: '#/components/responses/Error' }
   *       404: { $ref: '#/components/responses/Error' }
   *       409:
   *         description: The payment is not CAPTURED, or Idempotency-Key conflict
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Error' }
   *       422:
   *         description: The provider declined the refund; the payment stays CAPTURED
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Payment' }
   *       502: { $ref: '#/components/responses/Error' }
   */
  router.post(
    '/payments/:paymentId/refund',
    ...fanOnly,
    validate({ params: paymentIdParams }),
    once,
    asyncHandler(paymentController.refund),
  );

  /**
   * @openapi
   * /init:
   *   post:
   *     summary: Issue the payment token of a purchase session
   *     description: >
   *       Called by Booking when a purchase session starts. Internal: the buyer is anonymous
   *       and the route takes no credential, so it must be reachable only inside the tailnet,
   *       never from the Front (issue #40). The token (`pay_tok_` + 43 random characters) is
   *       the credential the Front authorizes with PATCH /authorize. Idempotent per purchaseId and eventSeatIds
   *       while the token is neither VOID nor expired (200 with the same token), so it takes
   *       no Idempotency-Key. If the seats changed, or the token is VOID or expired, the
   *       previous payment is voided and a new token is issued (201); an authorized
   *       previous payment has its hold released at the provider first (502 if the
   *       provider cannot). A captured or refunded payment cannot be replaced (409).
   *       `expiresAt` is the session deadline Booking set (C1): the token never outlives it.
   *       After it, PATCH /authorize and PATCH /capture answer 409 SESSION_EXPIRED, and the
   *       expiry sweep voids the payment, releasing any authorization hold (C6).
   *     tags: [Payments]
   *     security: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             additionalProperties: false
   *             required: [purchaseId, expiresAt, eventSeatIds, amount, currency]
   *             properties:
   *               purchaseId: { type: string, format: uuid }
   *               expiresAt: { type: string, format: date-time }
   *               eventSeatIds:
   *                 type: array
   *                 minItems: 1
   *                 items: { type: string }
   *               amount: { type: integer, minimum: 1, example: 150000 }
   *               currency: { type: string, example: MXN }
   *     responses:
   *       200:
   *         description: Existing non-VOID token returned (idempotent)
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 token: { type: string }
   *                 expiresAt: { type: string, format: date-time }
   *                 paymentId:
   *                   type: string
   *                   format: uuid
   *                   description: >
   *                     The payment behind the token. Booking captures with it
   *                     (POST /payments/{paymentId}/capture); the token does not contain it.
   *       201:
   *         description: New payment token created
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 token: { type: string }
   *                 expiresAt: { type: string, format: date-time }
   *                 paymentId:
   *                   type: string
   *                   format: uuid
   *                   description: >
   *                     The payment behind the token. Booking captures with it
   *                     (POST /payments/{paymentId}/capture); the token does not contain it.
   *       400: { $ref: '#/components/responses/Error' }
   *       409:
   *         description: The current payment is captured or refunded, or expiresAt has already passed (SESSION_EXPIRED)
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Error' }
   *       502: { $ref: '#/components/responses/Error' }
   */
  // No Idempotency-Key: /init is idempotent by itself (purchaseId and seats). A stored
  // response would be wrong here: once the token is VOID or expired, the same request
  // must issue a new token, not replay the old one.
  router.post('/init', validate({ body: initPaymentBody }), asyncHandler(paymentController.init));

  /**
   * @openapi
   * /capture:
   *   patch:
   *     summary: Capture an authorized payment by token, idempotently
   *     description: >
   *       Called by Booking in step C4 once the seats are confirmed. Captures an AUTHORIZED
   *       payment by the token that POST /init issued. If the payment is already CAPTURED
   *       (from an earlier call), returns 200 `{ status: "CAPTURED" }` without charging again.
   *       Internal: it takes no credential and must be reachable only inside the tailnet,
   *       never from the Front (issue #40).
   *     tags: [Payments]
   *     security: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             additionalProperties: false
   *             required: [token]
   *             properties:
   *               token: { type: string }
   *     responses:
   *       200:
   *         description: Payment captured (now or by an earlier call)
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 status: { type: string, example: CAPTURED }
   *       202:
   *         description: Capture pending at the provider; result arrives via webhook
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 status: { type: string, example: PENDING }
   *       400: { $ref: '#/components/responses/Error' }
   *       404:
   *         description: No payment has this token
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Error' }
   *       409:
   *         description: >
   *           Payment is not AUTHORIZED (e.g. INITIALIZED, PENDING, FAILED, VOID), or its
   *           purchase session expired (SESSION_EXPIRED): it is never captured after the deadline
   *         content:
   *           application/json:
   *             schema: { $ref: '#/components/schemas/Error' }
   *       422:
   *         description: Provider declined the capture
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 status: { type: string, example: FAILED }
   *       502: { $ref: '#/components/responses/Error' }
   */
  router.patch(
    '/capture',
    validate({ body: captureByTokenBody }),
    asyncHandler(paymentController.captureByToken),
  );

  return router;
}

module.exports = { buildPaymentRoutes };
