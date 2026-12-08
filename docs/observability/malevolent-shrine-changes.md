# Observabilidad del Payment Service: cambios pendientes en `malevolent-shrine`

Este documento reúne todo lo que falta en `malevolent-shrine` para que la observabilidad
de los issues **#28** (logs → Loki), **#29** (trazas → Tempo), **#30** (métricas HTTP RED →
Prometheus) y **#31** (métricas de negocio → Prometheus) funcione en producción. El código
del Payment Service ya está en `main`. Este repo no despliega, así que estos cambios los
tiene que aplicar el lead, que es quien tiene acceso a `malevolent-shrine`.

Sustituye a `issue-29-malevolent-shrine-todo.md` y `malevolent-shrine-issues-30-31.md`.

## 0. Qué cambió respecto a los issues originales

- **Ya no existe la notificación a Booking.** El callback `POST /internal/payments/result`
  (`HttpBookingNotifier`) se eliminó en #43: Booking conoce cada resultado por la
  respuesta de su propia llamada. Por eso **no se implementan** ni hay que configurar:
  - `payment_booking_notifications_total` y `payment_booking_notification_attempts`;
  - la alerta "fallo al notificar a Booking";
  - el edge `payment-service → booking` del service graph de Tempo, ni el span hacia Booking.
- **Hay dos endpoints nuevos** que también hay que observar: `POST /init` (Booking emite el
  token `pay_tok_<paymentId>`) y `PATCH /authorize` (el Front autoriza con la tarjeta).
  Ambos tienen span (`payment.init`, `payment.authorize`), métricas de transición y logs de
  dominio.
- **`OTEL_METRICS_EXPORTER` no hace falta.** `Telemetry.js` configura su propio lector OTLP
  (cada 15 s) en cuanto existe `OTEL_EXPORTER_OTLP_ENDPOINT`. Ponerlo no estorba, pero no
  cambia nada.

## 1. Manifiesto: `appDefinitions/ninjava/payment-service.yml`

Sin este cambio el servicio desplegado no exporta ni una traza ni una métrica, aunque el
código ya esté listo.

### 1.1 `command`

El SDK de OpenTelemetry tiene que cargarse **antes** que express, pg y undici. El `CMD`
del Dockerfile ya lo hace, pero el manifiesto sobrescribe el comando:

```yaml
command:
  - sh
  - -c
  - ./node_modules/.bin/knex migrate:latest && exec node --require ./src/infrastructure/observability/Telemetry.js src/index.js
```

El `knex migrate:latest` se mantiene tal como está hoy en el manifiesto. Según el contrato
del repo, migrar le corresponde a quien despliega (`npm run db:migrate` antes del rollout),
no al servicio. Si el lead prefiere sacar la migración del arranque, basta con dejar
`exec node --require … src/index.js`.

### 1.2 `env`

```yaml
env:
  - name: OTEL_EXPORTER_OTLP_ENDPOINT
    value: http://observability.alloy:4318 # OTLP/HTTP de Alloy: trazas y métricas
  - name: OTEL_SERVICE_NAME
    value: payment-service
  - name: OTEL_TRACES_SAMPLER
    value: parentbased_always_on # respeta la decisión de Traefik (sampleRate 1.0)
  - name: LOG_LEVEL
    value: info
```

- `networking.exposeToPlatform: true` ya está puesto, y es lo que permite al contenedor
  llegar a `observability.alloy`.
- Sin endpoint, o con `OTEL_SDK_DISABLED=true`, el SDK no arranca y el servicio funciona
  igual. Un fallo del exportador nunca afecta a las peticiones.
- El SDK lee las `OTEL_*` directamente: es la única excepción documentada a la regla de que
  sólo `config` lee variables de entorno.

## 2. Logs (#28): Alloy y Grafana

El servicio escribe en stdout una línea JSON compacta por evento (sin espacios, que es lo
que espera la regex del §2.2), por ejemplo:

```text
{"level":"info","time":"2026-12-08T06:29:57.415Z","service":"payment-service","trace_id":"4bf9…","span_id":"00f0…","paymentId":"dc6d…","sessionId":"3333…","status":"AUTHORIZED","operation":"create","provider":"stripe","msg":"payment authorized"}
```

Tipos de línea:

- **Acceso**: una por petición, salvo `GET /health`. Lleva `method`, `route` (la plantilla,
  p. ej. `/payments/:paymentId/capture`, o `unmatched`), `status`, `duration_ms`, `user_id`
  e `idempotent_replayed`. `Authorization`, `Stripe-Signature`, `Cookie` e
  `Idempotency-Key` salen como `[REDACTED]`. Los cuerpos nunca se registran.
- **Dominio**:
  - `payment <estado>` (initialized/pending/authorized/captured/failed/refunded/voided),
    con `paymentId`, `sessionId`, `status`, `operation`, `provider` y `declineReason`;
  - `webhook processed`, con `eventId`, `eventType`, `outcome`, `reason` y `paymentId`.
- **Errores**: `unhandled internal server error` y `fatal` en `uncaughtException` /
  `unhandledRejection`.

### 2.1 `observability/alloy/config.alloy`, en `loki.process "containers"`

Añadir una etapa para el contenedor del Payment Service. `level` pasa a ser label (tiene
baja cardinalidad) y `trace_id` va como structured metadata. **Ni `trace_id` ni `paymentId`
pueden ser labels.**

```alloy
stage.match {
  selector = "{container=\"ninjava.payment-service\"}"

  stage.json {
    expressions = { level = "level", trace_id = "trace_id" }
  }
  stage.labels {
    values = { level = "" }
  }
  stage.structured_metadata {
    values = { trace_id = "" }
  }
}
```

### 2.2 `observability/grafana/provisioning/datasources/datasources.yml`, en el datasource Loki

Hoy los `derivedFields` sólo reconocen el `"TraceId":"…"` de Traefik. Hay que añadir un
segundo campo para que una línea del Payment Service abra su traza en Tempo:

```yaml
derivedFields:
  # … el de Traefik se queda como está …
  - name: trace_id
    matcherRegex: '"trace_id":"(\w+)"'
    url: "$${__value.raw}"
    datasourceUid: <uid del datasource Tempo>
```

## 3. Trazas (#29): nada que cambiar en el stack

Con el manifiesto del §1, Tempo recibe:
`traefik → payment-service (POST /payments, payment.create) → pg → Stripe POST /v1/payment_intents`.

Los webhooks de Stripe empiezan una traza raíz `webhook.handle` con `stripe.event_id` y
`stripe.event_type`. El metrics-generator de Tempo (`span-metrics`, `service-graphs`) genera
solo el edge `traefik → payment-service`.

**Coordinación:** Booking (`sap-atitos`) debería propagar `traceparent` en sus llamadas,
para que la traza empiece en Booking y no en Traefik.

## 4. Métricas (#30 y #31): dashboards

Las métricas llegan por OTLP a Alloy, que las escribe en Prometheus. **No hay que añadir
ningún scrape.** Los puntos del nombre pasan a `_`, y Alloy añade el sufijo de unidad.
`job` es `payment-service`, el `service.name`; las consultas usan `job=~".*payment-service"`
por si se añade un namespace.

Nombres tal como quedan en Prometheus:

| Grupo                   | Métricas                                                                                                                                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP servidor           | `http_server_request_duration_seconds_{bucket,sum,count}`, con labels `http_request_method`, `http_route` (plantilla o `unmatched`) y `http_response_status_code`. Buckets: 5 ms … 10 s. Sin `/health`.                                       |
| HTTP cliente (Stripe)   | `http_client_request_duration_seconds_*` por `server_address`                                                                                                                                                                                 |
| Pool de BD              | `db_pool_used`, `db_pool_free`, `db_pool_pending_acquires`, `db_pool_pending_creates` (máximo `DB_POOL_MAX` = 10 en producción)                                                                                                               |
| Runtime                 | `nodejs_eventloop_delay_p99_seconds` (también `_p50`/`_p90`/`_max`/`_mean`), `nodejs_eventloop_utilization_ratio`, `v8js_memory_heap_used_bytes`, `v8js_gc_duration_seconds_bucket`                                                           |
| Rate limit              | `payment_rate_limit_exceeded_total{route="/payments"\|"/init"}`                                                                                                                                                                               |
| Negocio                 | `payment_status_transitions_total{from,to,trigger}`, `payment_created_total{result,currency}`, `payment_amount_minor_total{currency,status}`, `payment_declines_total{reason}`, `payment_session_conflicts_total`                             |
| Proveedor (Stripe)      | `payment_provider_request_duration_seconds_*{operation,outcome}`, `payment_provider_retries_total{operation}`, `payment_provider_circuit_state` (0 cerrado, 1 semiabierto, 2 abierto), `payment_provider_circuit_rejections_total{operation}` |
| Webhooks / idempotencia | `payment_webhook_events_total{type,outcome,reason}`, `payment_webhook_signature_failures_total`, `payment_idempotency_total{result}`                                                                                                          |
| Pendientes              | `payment_pending_count{status="PENDING"}`, `payment_pending_age_seconds{status="PENDING"}`                                                                                                                                                    |

> Conviene confirmar los nombres de runtime en Grafana → Explore antes de fijar los paneles:
> el sufijo de unidad depende de la configuración de `otelcol.exporter.prometheus`.
> `payment_provider_circuit_state` sólo existe con `PAYMENT_PROVIDER=stripe`.

### 4.1 Provider de dashboards

Hoy en `observability/grafana/provisioning/` sólo existe `datasources/`. Hay que crear
`observability/grafana/provisioning/dashboards/payment-service.yml`:

```yaml
apiVersion: 1
providers:
  - name: payment-service
    folder: Payment Service
    type: file
    disableDeletion: true
    options:
      path: /etc/grafana/provisioning/dashboards/payment-service # montar aquí el JSON
```

Además hay que montar esa carpeta en el contenedor de Grafana del compose de
`observability/`, junto con el JSON del dashboard.

### 4.2 Dashboard "Payment Service"

**Fila 1: HTTP RED, runtime y pool (#30)**

| Panel                                    | Consulta                                                                                                                                                                                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RPS por ruta                             | `sum by (http_route) (rate(http_server_request_duration_seconds_count{job=~".*payment-service"}[5m]))`                                                                                                                                 |
| % 5xx                                    | `sum(rate(http_server_request_duration_seconds_count{job=~".*payment-service",http_response_status_code=~"5.."}[5m])) / sum(rate(http_server_request_duration_seconds_count{job=~".*payment-service"}[5m]))`                           |
| % 4xx (aparte; 409/422 son de negocio)   | la misma consulta con `=~"4.."`                                                                                                                                                                                                        |
| p50 / p95 / p99 por ruta (con exemplars) | `histogram_quantile(0.95, sum by (le, http_route) (rate(http_server_request_duration_seconds_bucket{job=~".*payment-service"}[5m])))`. Activar **Exemplars**: el datasource Prometheus ya tiene `exemplarTraceIdDestinations` → Tempo. |
| Traefik vs app                           | `histogram_quantile(0.95, sum by (le) (rate(traefik_service_request_duration_seconds_bucket{service="ninjava-payment-service@file"}[5m])))` frente a la misma consulta sobre `http_server_request_duration_seconds_bucket`             |
| Pool de BD                               | `db_pool_used`, `db_pool_free`, `db_pool_pending_acquires`, `db_pool_pending_creates` (línea de referencia en 10)                                                                                                                      |
| Event loop                               | `nodejs_eventloop_delay_p99_seconds`, `nodejs_eventloop_utilization_ratio`                                                                                                                                                             |
| Heap / GC                                | `v8js_memory_heap_used_bytes`, `rate(v8js_gc_duration_seconds_sum[5m])`                                                                                                                                                                |
| 429                                      | `sum by (route) (increase(payment_rate_limit_exceeded_total{job=~".*payment-service"}[5m]))`                                                                                                                                           |

**Fila 2: Payments – business (#31)**

| Panel                            | Consulta                                                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Pagos por minuto por resultado   | `sum by (result) (rate(payment_created_total[5m])) * 60`                                                                                       |
| Transiciones                     | `sum by (from, to, trigger) (rate(payment_status_transitions_total[5m]))`. Incluye `/init` (→ VOID) y `/authorize` (→ AUTHORIZED/FAILED/VOID). |
| Motivos de rechazo               | `sum by (reason) (rate(payment_declines_total[5m]))`                                                                                           |
| Volumen capturado/reembolsado    | `sum by (currency, status) (increase(payment_amount_minor_total[1h])) / 100`, en unidades mayores                                              |
| Latencia de Stripe               | `histogram_quantile(0.95, sum by (le, operation) (rate(payment_provider_request_duration_seconds_bucket[5m])))`                                |
| Reintentos a Stripe              | `sum by (operation) (rate(payment_provider_retries_total[5m]))`                                                                                |
| Circuit breaker (state timeline) | `payment_provider_circuit_state` y `sum by (operation) (rate(payment_provider_circuit_rejections_total[5m]))`                                  |
| Webhooks                         | `sum by (type, outcome, reason) (rate(payment_webhook_events_total[5m]))` y `increase(payment_webhook_signature_failures_total[5m])`           |
| Idempotencia                     | `sum by (result) (rate(payment_idempotency_total[5m]))`                                                                                        |
| Pagos en PENDING                 | `payment_pending_count` y `payment_pending_age_seconds`                                                                                        |

## 5. Alertas

Pueden ir como reglas de Prometheus (`rule_files`) o en el provisioning de alerting de
Grafana, según lo que ya use el stack. Las condiciones y su respuesta operativa están
documentadas en `docs/operations/runbook.md` (§9 y §10).

```yaml
groups:
  - name: payment-service
    rules:
      - alert: PaymentHighLatencyCreate
        expr: histogram_quantile(0.95, sum by (le) (rate(http_server_request_duration_seconds_bucket{job=~".*payment-service",http_request_method="POST",http_route="/payments"}[5m]))) > 3
        for: 5m
      - alert: PaymentHighLatencyAuthorize
        expr: histogram_quantile(0.95, sum by (le) (rate(http_server_request_duration_seconds_bucket{job=~".*payment-service",http_request_method="PATCH",http_route="/authorize"}[5m]))) > 3
        for: 5m
      - alert: PaymentHigh5xxRatio
        expr: sum(rate(http_server_request_duration_seconds_count{job=~".*payment-service",http_response_status_code=~"5.."}[5m])) / sum(rate(http_server_request_duration_seconds_count{job=~".*payment-service"}[5m])) > 0.02
        for: 5m
      - alert: PaymentDbPoolSaturated
        expr: db_pool_pending_acquires{job=~".*payment-service"} > 0
        for: 2m
      - alert: PaymentRateLimited # Booking comparte una sola IP: cualquier 429 es tráfico legítimo perdido
        expr: increase(payment_rate_limit_exceeded_total{job=~".*payment-service"}[5m]) > 0
      - alert: PaymentProviderCircuitOpen
        expr: payment_provider_circuit_state == 2
        for: 1m
      - alert: PaymentWebhookSignatureFailures # secreto equivocado o intento de ataque
        expr: increase(payment_webhook_signature_failures_total[5m]) > 0
      - alert: PaymentsStuckPending # el route del webhook de Stripe aún no es público: 3DS no sale de PENDING
        expr: payment_pending_count > 5 # ajustar N al tráfico real
        for: 30m
      - alert: PaymentDeclineRatioSpike
        expr: (sum(rate(payment_declines_total[15m])) / sum(rate(payment_created_total[15m]))) > 2 * (sum(rate(payment_declines_total[1d])) / sum(rate(payment_created_total[1d])))
        for: 15m
```

## 6. Verificación tras desplegar

1. **Trazas:** una petición `POST /payments` a través de Traefik aparece en Tempo como **una
   sola traza** `traefik → payment-service → pg → Stripe`. La respuesta lleva
   `traceresponse` y `X-Trace-Id`, y los errores incluyen `error.traceId`. `GET /health`
   no genera spans.
2. **Logs:** en Loki, `{container="ninjava.payment-service"} | level="error"` funciona;
   `{container="ninjava.payment-service"} | json | paymentId="<uuid>"` devuelve la línea
   de dominio; el campo `trace_id` de una línea abre su traza en Tempo.
3. **Métricas:** en Prometheus aparecen `http_server_request_duration_seconds_*` con
   `http_route` como plantilla (sin ids), `db_pool_*`, runtime y `payment_*`. Los
   exemplars del panel de latencia abren la traza.
4. **Service graph:** muestra el edge `traefik → payment-service`. Ya no hay edge hacia
   Booking.
