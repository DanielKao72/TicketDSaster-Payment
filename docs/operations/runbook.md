# Operations Runbook — Payment Service

Short, actionable playbooks for the incidents that need a human. Every reference below
is a **provider reference** stored in `transactions.provider_reference` (for Stripe, the
PaymentIntent id `pi_...`, or the Refund id `re_...` for a refund; `charge.*` webhooks are
matched through their PaymentIntent, so a Charge id `ch_...` is never stored).

Start by finding the payment in the Payment Store:

```sql
SELECT p.id, p.status, p.decline_reason, p.updated_at, t.type, t.status, t.provider_reference
FROM payments p
JOIN transactions t ON t.payment_id = p.id
WHERE p.id = '<paymentId>'
ORDER BY t.created_at;
```

## 1. PENDING payments that are too old

**Symptom:** a payment stays `PENDING` after the provider already decided. The
`payment_pending_count` and `payment_pending_age_seconds` gauges (§9) show how many
there are and how old the oldest one is.

1. Copy its `provider_reference` and open it in the Stripe Dashboard (`Payments` →
   search the `pi_...`).
2. If Stripe shows `succeeded` / `canceled` / a decline, open **Developers → Events**,
   find the matching `payment_intent.*` event and use **Resend**. The webhook is
   idempotent: a duplicate delivery is acknowledged and ignored.
3. If there is no event in Stripe either, the intent never completed: cancel it in the
   dashboard and let Booking create a new payment for the Session.

Do **not** update `payments.status` by hand while the intent is still open: the next
webhook would then be an invalid transition.

## 2. AUTHORIZED payments without capture

**Symptom:** `status = AUTHORIZED` and `updated_at` older than the agreed capture window.

```sql
SELECT p.id, p.session_id, p.updated_at, t.provider_reference
FROM payments p
JOIN transactions t ON t.payment_id = p.id AND t.type = 'CHARGE'
WHERE p.status = 'AUTHORIZED'
ORDER BY p.updated_at;
```

1. If Booking confirmed the seats, capture with
   `POST /payments/{paymentId}/capture` (requires an `Idempotency-Key`).
2. If Booking did not confirm, let the authorization expire at the provider and do not
   capture. Stripe releases the hold automatically; the payment stays `AUTHORIZED` in
   this service until a `payment_intent.canceled` webhook marks it `FAILED`.
3. Never capture from the Stripe Dashboard without recording it here: the service would
   not know the money moved.

## 3. Stripe outage or degradation

1. Confirm at <https://status.stripe.com>. The provider adapter already retries with
   backoff and maps timeouts to **502**; Booking sees the 502 and owns the user-facing
   message.
2. No payment is persisted when authorization fails with a provider error, so the retry
   is clean and reuses the same idempotency key (no double charge).
3. If the outage is long, pause Booking's purchase flow rather than retrying from here.
   Re-drive stuck payments with the PENDING playbook once Stripe is healthy.

## 4. Stuck Idempotency Keys

**Symptom:** `409 IDEMPOTENCY_IN_PROGRESS` for a key whose first request never finished
(process crash or deploy mid-request).

```sql
SELECT key, request_hash, payment_id, response_status, created_at
FROM idempotency_keys
WHERE response_status IS NULL
ORDER BY created_at;
```

1. First confirm in the provider dashboard that the charge for `payment_id` did not
   happen (or already happened and is recorded). The key only blocks the retry.
2. Delete the stale row only after that check: `DELETE FROM idempotency_keys WHERE key = '<key>';`
3. The client retries with the same `Idempotency-Key`; the provider idempotency key makes
   the retry safe.

Rows with a `response_status` are completed and can stay; they are what makes retries
replay the original response.

## 5. Webhooks rejected (400)

- `INVALID_WEBHOOK_SIGNATURE`: the endpoint secret does not match
  `STRIPE_WEBHOOK_SECRET`, or the request sat longer than 5 minutes. Compare
  the signing secret in **Developers → Webhooks** with the deployment's env var, then
  resend the event from the dashboard.
- `INVALID_WEBHOOK_PAYLOAD`: the body is not a Stripe event. Check that no proxy is
  rewriting it; the signature is computed over the exact raw bytes.

## 6. Tracing a payment through the system (OpenTelemetry)

Every request carries one trace from Traefik through this service to Stripe
and Postgres, visible in Tempo (Grafana → Explore → Tempo).

1. Get the trace id from the caller: every response carries it in the
   `traceresponse` and `X-Trace-Id` headers, and every error body in
   `error.traceId`. Booking quotes it in bug reports.
2. In Tempo, search by that trace id. A `POST /payments` trace reads:
   `traefik → payment-service (POST /payments, payment.create)` → `pg` spans →
   `POST /v1/payment_intents` (Stripe).
   Webhooks arrive without a parent and start their own root trace
   (`webhook.handle`, with `stripe.event_id` / `stripe.event_type`).
3. `GET /health` creates no spans on purpose (the orchestrator polls it
   constantly), so it carries no trace id.
4. If traces stop at Traefik, the service is not exporting: check that the
   deployment sets `OTEL_EXPORTER_OTLP_ENDPOINT=http://observability.alloy:4318`
   and that `OTEL_SDK_DISABLED` is not `true`. Without an endpoint the SDK does
   not start and the service keeps working with no-op tracing. An exporter
   failure never affects requests.

The service itself never deploys: the changes the Shrine manifest, Alloy and Grafana
need (malevolent-shrine repo, lead only) are collected in
[`docs/observability/malevolent-shrine-changes.md`](../observability/malevolent-shrine-changes.md).

## 7. VOID tokens (PATCH /authorize attempt limit)

**Symptom:** a buyer reports the Front answers 429 and the payment is `VOID`.

```sql
SELECT p.id, p.status, p.authorize_attempts, p.authorize_attempts_window_started_at,
       p.decline_reason, p.updated_at
FROM payments p
WHERE p.id = '<paymentId>';
```

1. `authorize_attempts` reached `AUTHORIZE_MAX_ATTEMPTS` (default 3) within
   `AUTHORIZE_WINDOW_MS` (default 10 minutes): the token is void and can no longer
   be authorized or captured. This is by design (ADR-006) — do not un-void it by hand.
2. The buyer starts over: Booking issues a new token (POST /init) for the Session.
   A VOID payment never blocks a new payment for the same Session.
3. If the attempts look wrong (e.g. attempts counted without a card try), check
   `transactions` for the failed CHARGE rows: only a provider decline counts; a
   provider outage (502) never counts, and a network retry with the same
   `Idempotency-Key` replays the original answer without counting again.

### Expired sessions (409 SESSION_EXPIRED)

After the session's `expires_at`, `PATCH /authorize` and `PATCH /capture` answer
`409 SESSION_EXPIRED`, and the expiry sweep voids the payment. The log line
`expired payments voided` lists what each run voided. If
`could not void an expired payment` repeats for the same `paymentId`, the provider
is not releasing the AUTHORIZED hold: the payment stays AUTHORIZED and is retried
every run. Check the provider, not the payment. Open payments past their deadline:

```sql
SELECT id, status, expires_at
FROM payments
WHERE expires_at < now() - interval '2 minutes'
  AND status IN ('INITIALIZED', 'PENDING', 'FAILED', 'AUTHORIZED')
ORDER BY expires_at;
```

## 8. Structured Logs (Grafana / Loki)

The payment service writes single-line JSON logs to `stdout` (collected by Grafana Alloy into Loki). Sensitive headers (`Authorization`, `Stripe-Signature`, `Cookie`, `Idempotency-Key`) and request/response bodies are redacted and never logged.

### Common LogQL queries

Find all error logs for the service:

```logql
{container="ninjava.payment-service"} | level="error"
```

Find all logs related to a specific payment (every API operation writes one
`payment <status>` line with `paymentId`, `sessionId`, `status`, `operation`,
`provider` and `declineReason`; every webhook writes `webhook processed` with
`eventId`, `eventType`, `outcome`, `reason` and `paymentId`):

```logql
{container="ninjava.payment-service"} | json | paymentId="<payment-uuid>"
```

Correlate a log line with its distributed trace in Tempo using the `trace_id` field attached to each JSON log entry.

## 9. Business Metrics & Alerts (Prometheus / Grafana)

All custom domain and integration metrics are prefixed with `payment_` and use bounded enum labels only (never payment IDs, user IDs, amounts, or card data).

| Metric                                      | Type             | Labels (bounded)                                                                                                            | Alert it backs                    |
| ------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `payment_status_transitions_total`          | counter          | `from`, `to`, `trigger` (`api`\|`webhook`)                                                                                  | —                                 |
| `payment_created_total`                     | counter          | `result` (`AUTHORIZED`\|`CAPTURED`\|`FAILED`\|`PENDING`), `currency`                                                        | —                                 |
| `payment_amount_minor_total`                | counter          | `currency`, `status` (`CAPTURED`\|`REFUNDED`)                                                                               | —                                 |
| `payment_declines_total`                    | counter          | `reason` (bounded decline codes + `other`\|`unknown`)                                                                       | Decline ratio jumps over baseline |
| `payment_session_conflicts_total`           | counter          | —                                                                                                                           | —                                 |
| `payment_provider_request_duration_seconds` | histogram        | `operation` (`authorize`\|`capture`\|`refund`\|`voidAuthorization`), `outcome` (`ok`\|`declined`\|`unavailable`\|`timeout`) | —                                 |
| `payment_provider_retries_total`            | counter          | `operation`                                                                                                                 | —                                 |
| `payment_provider_circuit_state`            | observable gauge | `0` (closed), `1` (half-open), `2` (open)                                                                                   | Circuit `OPEN` > 1 min            |
| `payment_provider_circuit_rejections_total` | counter          | `operation`                                                                                                                 | Circuit `OPEN` > 1 min            |
| `payment_webhook_events_total`              | counter          | `type`, `outcome` (`applied`\|`duplicate`\|`ignored`), `reason`                                                             | —                                 |
| `payment_webhook_signature_failures_total`  | counter          | —                                                                                                                           | Signature failures rising         |
| `payment_idempotency_total`                 | counter          | `result` (`new`\|`replayed`\|`mismatch`\|`in_progress`\|`store_error`)                                                      | —                                 |
| `payment_pending_count`                     | observable gauge | `status` (`PENDING`)                                                                                                        | PENDING > N for 30 min            |
| `payment_pending_age_seconds`               | observable gauge | `status` (`PENDING`); age of the oldest PENDING payment, 0 when none                                                        | PENDING > N for 30 min            |

## 10. HTTP RED, Runtime & DB Pool Alerts (Prometheus / Grafana)

The service pushes OTLP metrics every 15 s to `observability.alloy:4318` whenever `OTEL_EXPORTER_OTLP_ENDPOINT` is set (the metric reader is configured in `Telemetry.js`, so `OTEL_METRICS_EXPORTER` is not needed). Requests that match no route are counted under `http_route="unmatched"`, never the raw URL; `payment_rate_limit_exceeded_total` carries `route` = `/payments` or `/init`.

### Alert rules

| Alert                             | Condition                                                                                                                                                                                                                      | Action                                                                                                                               |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| **High `POST /payments` latency** | `histogram_quantile(0.95, sum by (le) (rate(http_server_request_duration_seconds_bucket{job=~".*payment-service", http_request_method="POST", http_route="/payments"}[5m]))) > 3` for 5 min                                    | Check Tempo exemplars on the latency panel to see whether time is spent in Stripe (`POST /v1/payment_intents`) or Postgres.          |
| **High 5xx error ratio**          | `sum(rate(http_server_request_duration_seconds_count{job=~".*payment-service", http_response_status_code=~"5.."}[5m])) / sum(rate(http_server_request_duration_seconds_count{job=~".*payment-service"}[5m])) > 0.02` for 5 min | Check Loki logs and Tempo error traces (`502` points to Stripe; `500` points to DB/internal).                                        |
| **DB pool saturation**            | `db_pool_pending_acquires{job=~".*payment-service"} > 0` sustained                                                                                                                                                             | Check `db_pool_used` vs `DB_POOL_MAX` (10) and `pg` span durations for slow queries or locks.                                        |
| **Rate limit hit on `/payments`** | `increase(payment_rate_limit_exceeded_total{job=~".*payment-service"}[5m]) > 0`                                                                                                                                                | Booking shares a single IP; any 429 means legitimate traffic is being dropped. Investigate traffic spike or adjust `RATE_LIMIT_MAX`. |

## 11. Network exposure and CORS (purchase flow, issue #40)

The purchase flow has no buyer JWT, so the deployment is part of its security:

| Route                                                                | Who calls it                | Exposure                                                                                                           |
| -------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `POST /init`, `PATCH /capture`, `POST /payments/{paymentId}/capture` | Booking                     | **Tailnet only.** They take no credential: anyone who reaches them can issue tokens or capture authorized payments |
| `PATCH /authorize`                                                   | The Front, from the browser | Public. Authenticated by the random payment token; rate limited per client IP                                      |
| `POST /webhooks/payments`                                            | Stripe                      | Public. Authenticated by `Stripe-Signature`                                                                        |
| `GET /health`                                                        | The orchestrator            | As the platform needs                                                                                              |
| `POST /payments`, `GET /payments*`, refund                           | Booking (Fan JWT)           | Tailnet; they require the Fan JWT anyway                                                                           |

**Symptom:** the Front's `PATCH /authorize` fails in the browser with a CORS error
while the same call works with curl.

1. Check that the Front's exact origin (scheme, host and port, no trailing slash) is in
   `CORS_ALLOWED_ORIGINS` (comma separated). An origin outside the list gets no CORS
   headers, and an empty list turns CORS off.
2. The preflight (`OPTIONS /authorize`) must answer 204 with
   `Access-Control-Allow-Origin` set to that origin.
3. If every buyer reaches the service through one proxy, they share one client IP and
   one rate-limit budget (`RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_MS`): raise it.
