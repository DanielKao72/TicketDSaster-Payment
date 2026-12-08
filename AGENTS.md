# AGENTS.md

This file provides guidance to AI coding agents when working with code in this repository.

## Overview

Payment Service for the Ticket D-Saster platform (Node.js 20 + Express, CommonJS, PostgreSQL via knex). The service code and its `package.json` live in `payment-service/`. Design docs are in `docs/`, release scripts in `scripts/`, and CI workflows in `.github/workflows/`. The payment endpoints (`/payments`, capture, refund) run against a mocked provider (`FakePaymentProvider`). The purchase flow is `POST /init` (Booking issues the session's random `pay_tok_…` token as an INITIALIZED payment) and then `PATCH /authorize` (the Front authorizes that token with the card, counting attempts), and Booking captures it. The buyer is anonymous (C1: only a name and an email, no account), so the purchase flow carries no JWT and its payments have no `userId` (issue #40): see the Auth convention. When `/init` replaces an AUTHORIZED token because the seats changed, the provider releases the hold first (`PaymentProvider.voidAuthorization`). The provider webhook is implemented: `POST /webhooks/payments` verifies the Stripe signature over the raw body, deduplicates by event id and tolerates out-of-order events (only valid transitions are applied and terminal states never move). **No callbacks to Booking:** Payment never calls the Booking Service. Booking learns each result (including FAILED) from the response of the call it made to this service (for example `POST /payments/{paymentId}/capture`, which backs Booking's own `PATCH /capture`), and the Session expiry runs on Booking's own clock (C6). Payment closes its own side from the deadline Booking sends on `/init` (`expiresAt`): after it, `/authorize` and `/capture` answer 409 `SESSION_EXPIRED`, and an expiry sweep (`ExpirePaymentsUseCase`, started in `src/index.js`) voids the open payments and releases AUTHORIZED holds at the provider. Adding a callback needs a new agreement with the Booking team and a PRD update first.

## Commands

Run from `payment-service/`:

```bash
npm install                                # also installs the husky git hooks (prepare script)
npm start                                  # node src/index.js (PORT from env, default 3000)
npm run lint                               # eslint + prettier --check
npm run format                             # prettier --write
npm test                                   # node --test (built-in runner, discovers tests/)
node --test tests/Health.test.js           # single test file
node --test --test-name-pattern="health"   # tests matching a name
npm run openapi                            # writes openapi.json (APP_VERSION overrides info.version)
npm run token -- --sub <uuid> --role Fan   # signs a dev JWT with JWT_SECRET
npm run db:migrate | db:rollback | db:seed # knex, needs DATABASE_URL
docker compose up --build                  # Postgres, then migrate, then seed (dev only), then the service (cp .env.example .env first)
```

From the repo root, `scripts/changelog.sh HEAD` previews the next release notes and `scripts/bump.sh --dry-run` shows the next version.

## Architecture

**Hexagonal architecture** (ports and adapters). The layout of `payment-service/src/` is:

- `core/domain/`: the `Payment` aggregate, `PaymentStatus.js` (statuses and allowed transitions), the `Money.js` value object and domain errors.
- `core/use-cases/`: one class per use case (`CreatePaymentUseCase.js` → `CreatePaymentUseCase` with `execute()`). Ports are injected through the constructor.
- `ports/outbound/`: abstract classes named after the port, one per port: `PaymentRepository`, `PaymentProvider`, `IdempotencyStore`. Adapters `extend` them. The port's constructor calls `ensurePortImplementation` (`ports/Port.js`), which rejects instantiating the port itself and throws if the adapter does not override every method. An incomplete adapter therefore fails when it is created, not mid-payment.
- `adapters/`: `controllers/` (HTTP → use case), `repositories/` (knex implementations of the ports) and `providers/` (the payment provider ACL).
- `infrastructure/`: `config/`, `database/` (knex instance and its pool/timeout options, also used by `knexfile.js` for migrations), and `express/` (`App.js`, `OpenApi.js`, `routes/`, `middlewares/`).

Rules:

- **Dependency rule:** `src/core/` requires nothing outside itself: no express, knex, pg, adapters or infrastructure. An ESLint `no-restricted-syntax` rule in `eslint.config.js` enforces it.
- **Entrypoint:** `src/index.js` is the composition root. It is the only file that creates adapters, injects them into `buildApp(deps)` (`infrastructure/express/App.js`) and calls `listen()`.
- **Tests:** they call `buildApp().listen(0)` on an ephemeral port and hit it with global `fetch`. Use-case tests inject fakes instead of mocking modules (`FakePaymentProvider` in `adapters/providers/FakePaymentProvider.js` is the provider fake).
- **Naming:** files use UpperCamelCase and are named after what they export (`Payment.js`, `PaymentRepository.js`, `HealthController.js`, `HealthRoutes.js`). Tests keep the `.test.js` suffix (`Payment.test.js`). The exceptions are `index.js`, tool config files (`eslint.config.js`, `knexfile.js`) and knex migrations and seeds. Folders stay kebab-case (`use-cases/`). The port and its adapters are told apart by folder (`ports/outbound/PaymentRepository.js` vs `adapters/repositories/PostgresPaymentRepository.js`).
- **Config:** all env access goes through `src/infrastructure/config/index.js` (`appEnv`, `port`, `appVersion`, `database` (url, pool and timeouts per `APP_ENV`, overridable with `DB_*`), `paymentStore`, `jwt.secret`, `cors.allowedOrigins`). Don't read `process.env` anywhere else.
- **OpenAPI is generated from code.** Every route needs an `@openapi` JSDoc block in `src/infrastructure/express/routes/*.js`, which `src/infrastructure/express/OpenApi.js` (swagger-jsdoc) collects. `tests/OpenApi.test.js` checks the spec.
- **Payment Store schema** is in `db/migrations/` (`payments`, `transactions`, `idempotency_keys`, `payment_audit_log`, with native Postgres enums for statuses). `db/seeds/` holds dummy data with one payment per status. Change the schema with a new migration; never edit an applied one. Migrations never run on service startup: whoever deploys the image runs `npm run db:migrate` with it before the rollout (the `migrations` CI job checks them on every PR; `.github/workflows/migrate.yml` is an optional manual alternative that needs a `DATABASE_URL` per GitHub Environment). Seeds call `db/SeedGuard.js` and refuse to run with `APP_ENV=production` (the Docker image's default). `payment_audit_log` records every payment change and transaction through triggers; `transactions` are append-only, a payment's amount/currency/session/user never change, and deletes on payments, transactions and the audit log fail unless the transaction sets `payment_store.allow_delete = on` (only the dev seeds do). See `docs/operations/database.md`.

### Domain context (see `docs/ddd/domain-model.md`, `docs/architecture/c4-model.md`)

- Payments is a **Support** subdomain. Its callers are the **Booking Service** (`/init`, capture, and the Fan endpoints with the user's forwarded JWT) and the **Front**, only for `PATCH /authorize`. The service doesn't own booking, pricing, seats, events, or auth. It references `Session` and `Tickets` by id only.
- It is the only component that talks to the **external payment provider**. That access goes through an Anti-Corruption Layer: `src/ports/outbound/PaymentProvider.js` defines the contract, with one adapter per provider in `src/adapters/providers/`. Provider-specific statuses and types must not leak out of that folder.
- Use the ubiquitous language in code: `Payment` (aggregate root), `PaymentRequest`, `Transaction`, `Refund`, `PaymentStatus`, `IdempotencyKey`.

### Conventions for payment features

- **Money**: integer minor units (cents) plus an ISO 4217 `currency`. Never floats.
- **One active payment per Session**: `CreatePaymentUseCase` reserves the Session by saving the payment as PENDING before calling the provider; the repository enforces one non-FAILED payment per Session atomically (Postgres unique partial index `payments_one_active_per_session`) and throws `PaymentAlreadyExistsError`. If the provider fails, `discardPending` releases the reservation. `tests/infrastructure/express/routes/PaymentConcurrency.test.js` proves it under concurrent requests with different keys.
- **Status transitions** (`INITIALIZED`/`PENDING → AUTHORIZED → CAPTURED`, plus `FAILED`, `REFUNDED` and `VOID`) live only in the `Payment` aggregate (`core/domain/Payment.js`, rules in `PaymentStatus.js`). It throws `InvalidPaymentTransitionError` on an invalid transition, and the error handler maps that to 409.
- **Idempotency**: every POST that creates a payment or refund requires an `Idempotency-Key` header, except `POST /init`, which is idempotent by purchaseId and seats and must issue a new token once the old one is VOID or expired (a stored response would replay the dead token) (`infrastructure/express/middlewares/Idempotency.js`, persisted in `idempotency_keys` through the `IdempotencyStore` port). Provider retries reuse the same key, with timeouts and backoff.
- **Auth**: the service validates JWTs and never issues them (`infrastructure/express/middlewares/JwtAuth.js`; payload `{ sub, role: Fan|Organizer|VenueOwner, iat, exp }`). Role checks go through `middlewares/RequireRole.js`, never inline in controllers. The Fan JWT protects `POST /payments`, `GET /payments*` and refund. The purchase flow has no buyer JWT (issue #40):
  - `POST /init`, `PATCH /capture` and `POST /payments/{paymentId}/capture` take **no credential**: they are trusted by the network and must be reachable only inside the tailnet, never from the Front or the internet.
  - `PATCH /authorize` is authenticated by the payment token alone. The token is 256 random bits (`Payment.init`), never derived from the payment id, and is resolved with `PaymentRepository.findByToken`; a bare payment id is not a token. The Front calls it from the browser: allowed origins come from `CORS_ALLOWED_ORIGINS` (`middlewares/Cors.js`), and it is rate limited like `/payments` and `/init`.
- **Webhooks** from the provider must have their signature verified before they change a payment's status.
- Never store or log card data (PAN, CVV, expiry), because card capture is delegated to the provider.
- Use async/await throughout, with a centralized error-handling middleware (`infrastructure/express/middlewares/ErrorHandler.js`, which maps `DomainError` subclasses to status codes). Validate input (joi or zod) before the use-case layer.
- **Status codes**: 201 create, 200 query, 202 accepted but provider result pending, 400, 401, 403, 404, 409 duplicate or idempotency-key payload mismatch, 422 provider declined, 502 provider failure or timeout.
- **Tests** mirror `src/` under `tests/` (`tests/core/domain/Payment.test.js`). Domain tests need no fakes. Use-case tests inject fake ports (repository, provider, idempotency store). Route integration tests use a test or in-memory store. Tests that need a real Postgres use `tests/support/PostgresTestDatabase.js` and run only with `TEST_DATABASE_URL` (CI sets it in the `migrations` job). Explicitly cover idempotency (no double charge) and invalid transitions.

## Repository workflow

- `main` is protected: changes go through a PR and are squash-merged.
- Branches: `feature/`, `fix/`, `chore/`, `hotfix/` + kebab-case description.
- Commits and PR titles follow Conventional Commits (`feat(payment): add refund endpoint`). The husky `commit-msg` hook and `.github/workflows/commitlint.yml` enforce it. The `pre-commit` hook runs lint-staged.
- **CI** (`.github/workflows/on_pr.yml`) runs lint, tests and a Docker build on every PR and on pushes to `main`. Keep that file name: `scripts/bump.sh` looks it up.
- **Releases** are `vM.m.p` tags created with `scripts/bump.sh` from an up-to-date, CI-green `main`. Major deploys to prod and dev, minor to dev only, patch is published but not deployed. A pushed tag triggers `.github/workflows/release.yml`: the `docker-image` job builds the image, joins the tailnet (Tailscale OIDC) and pushes the semver tags of `ninjava-payment-service` to the registry (secrets `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_AUDIENCE`, `REGISTRY_USER`, `REGISTRY_PASS`); only then `github-release` creates the GitHub release with notes from `scripts/changelog.sh` and attaches `openapi.json`. This repo doesn't deploy: the deploying team pulls the image from the registry and must run `npm run db:migrate` with it before rolling it out, so the release pipeline needs no database secrets.
