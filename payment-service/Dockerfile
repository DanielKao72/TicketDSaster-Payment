# Build stage
FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .

# Run stage
FROM node:20-alpine
WORKDIR /app
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
COPY --from=builder /app /app
USER appuser
# Production unless told otherwise: seeds refuse to run and the production database
# defaults apply. docker-compose sets APP_ENV=development for local work.
ENV APP_ENV=production
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK CMD wget --spider -q http://localhost:3000/health || exit 1
# --require loads the OpenTelemetry bootstrap before express, pg and undici,
# so the instrumentations patch them (issue #29). It is a no-op without
# OTEL_EXPORTER_OTLP_ENDPOINT (local dev, tests).
CMD ["node", "--require", "./src/infrastructure/observability/Telemetry.js", "src/index.js"]
