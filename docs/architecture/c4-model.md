# Architecture — C4 Model

This document describes how the **Payment Service** fits into the overall Ticket D-Saster architecture, using the C4 levels (Context and Containers).

## Level 1 — System Context

![C4 - LVL 1 - System](/docs/architecture/C4%20-%20LVL%201%20-%20System.png)

At the system level, four types of actors interact with the platform, which in turn depends on two external systems:

- **Actors:** Fan, Buyer, Venue Owner, Organizer.
- **System:** Ticket D-Saster System.
- **External systems:** Payment System, Email System.

The external **Payment System** is precisely the dependency this service encapsulates: the Payment Service is the only part of Ticket D-Saster that talks to it.


## Level 2 — Containers

![C4 - LVL 2 - Containers](/docs/architecture/C4%20-%20LVL%202%20-%20Container.png)

In the container diagram, the Payment Service sits within the **Auth & Payments Domain** (team *Ninjava*).

### Responsibility at this level

> **Payment Service (backend):** Dedicated API to handle payment transactions.

### Inbound flows

| Source | Via | Description |
|---|---|---|
| `Booking Service` | HTTP inside the tailnet, no credential (`/init`, capture); propagated Fan JWT on `/payments` and refund | Leverage Payment: starts the charge for a ticket purchase |
| `D-Saster Front` | HTTPS from the browser (CORS allowlist), authenticated by the payment token | `PATCH /authorize`: authorizes the purchase session's token with the buyer's card |
| `External Payment Service` (Stripe) | HTTP webhook, `Stripe-Signature` over the raw body | Reports asynchronous results (`payment_intent.*`, `charge.refunded`) that resolve PENDING payments |

> The purchase flow is orchestrated by the `Booking Service`, which delegates the charge to this service. The only call a frontend makes is `PATCH /authorize` from the `D-Saster Front` ("Authorize card payment" in the Purchase flow - Revisited diagram); `Backstage` never calls it.

### Outbound flows

| Destination | Via | Description |
|---|---|---|
| `External Payment Service` | HTTP | Generate Payment Request to the external provider |
| `Payment Store` | Read/Write | Stores payments, transactions, their status, idempotency keys and the provider events already processed |

> **Note:** the container diagram picture above predates the Payment Store and the
> webhook flow. The text version below is the current container view; use it when the
> picture and this section disagree.

```mermaid
flowchart LR
  Booking["Booking Service"]
  Payment["Payment Service"]
  Store[("Payment Store<br/>payments · transactions<br/>idempotency_keys<br/>processed_provider_events")]
  Stripe["Stripe<br/>(external payment provider)"]

  Front["D-Saster Front"]
  Booking -->|"tailnet, no credential<br/>POST /init · /capture"| Payment
  Front -->|"HTTPS, payment token<br/>PATCH /authorize"| Payment
  Payment -->|"authorize · capture · refund<br/>timeouts + retries, same idempotency key"| Stripe
  Payment -->|"read / write"| Store
  Stripe -->|"webhook POST /webhooks/payments<br/>Stripe-Signature over the raw body"| Payment
```

### Webhook flow

1. Stripe sends `POST /webhooks/payments` with the raw body and a `Stripe-Signature`
   header. There is no JWT: the signature is the authentication, and it is verified
   before any status change.
2. The event id is recorded in `processed_provider_events`; a retried delivery is
   acknowledged with `200` and ignored.
3. The payment is resolved by `transactions.provider_reference`. The event is translated
   to a domain status (`AUTHORIZED`, `CAPTURED`, `FAILED` or `REFUNDED`) and only a valid
   transition is applied. Terminal states (`FAILED`, `REFUNDED`) never move, so an
   out-of-order event cannot roll a payment back.
4. The new status and its transaction are persisted together in the `Payment Store`.

### Token consumption

The Payment Service does **not** issue JWTs. On the Fan endpoints (`POST /payments`, `GET /payments*`, refund) it trusts the JWT issued by the `Auth Service`, propagated by the `Booking Service`, and only validates its signature and claims (`sub`, `role`) to know on whose behalf the payment is made.

The purchase flow has no buyer account (C1: the buyer only gives a name and an email), so no JWT exists for it (issue #40):

- **Booking → `POST /init`, `PATCH /capture`, `POST /payments/{paymentId}/capture`:** no credential. These routes are trusted by the network: they must be reachable only inside the tailnet, never from the Front or the internet. A payment issued by `/init` has no user (`user_id` is `NULL`).
- **Front → `PATCH /authorize`:** the payment token `/init` issued is the credential. It is 256 random bits, never derived from the payment id (which appears in logs and responses), and only an issued token resolves to a payment. The browser origin must be in `CORS_ALLOWED_ORIGINS`, and the route is rate limited per client IP.

## Session expiry (C6)

The token never outlives the purchase session (C1). `POST /init` stores the deadline Booking sets (`expiresAt`), and Payment enforces it on its own clock, without any callback to or from Booking:

- After the deadline, `PATCH /authorize` and `PATCH /capture` answer `409 SESSION_EXPIRED` and never call the provider. A token nobody authorized becomes VOID right away. `POST /init` rejects a deadline that has already passed and never returns an expired token again.
- An expiry sweep (`ExpirePaymentsUseCase`, every `EXPIRY_SWEEP_INTERVAL_MS`) voids the payments whose session ended more than `EXPIRY_SWEEP_GRACE_MS` ago and are still open, releasing AUTHORIZED holds at the provider. The grace lets an authorization that started just before the deadline finish first.

## Design notes

- The purchase confirmation email is sent by the `Booking Service` once the payment completes; the Payment Service only reports the payment result back to Booking.
- As a *Support*-type subdomain, the Payment Service does not contain "core" business logic (such as pricing, seat availability or ticket holds, which belong to Sales/Booking); its complexity lies in **transactional consistency**: idempotency, retries, timeouts, and reconciling asynchronous results (callbacks/webhooks) from the external provider.
- The external provider is accessed through an **adapter** (Anti-Corruption Layer), so it can be replaced without impacting the rest of the service or its consumers.
