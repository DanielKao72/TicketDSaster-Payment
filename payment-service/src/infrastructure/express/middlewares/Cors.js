// CORS for the routes the Front calls from the browser (PATCH /authorize, issue #40).
// Only the origins in the allowlist (config.cors.allowedOrigins, CORS_ALLOWED_ORIGINS)
// get CORS headers; any other origin gets none, so the browser blocks the response.
// An empty list turns CORS off (same-origin, or a gateway answers it). Never a
// wildcard: the request carries card details.
const ALLOWED_METHODS = 'PATCH';
const ALLOWED_HEADERS = 'Content-Type, Idempotency-Key';
const EXPOSED_HEADERS = 'Idempotent-Replayed, X-Trace-Id, traceresponse';
const PREFLIGHT_MAX_AGE_SECONDS = '600';

function cors({ allowedOrigins = [] } = {}) {
  const allowed = new Set(allowedOrigins);

  return (req, res, next) => {
    // The answer depends on Origin, so caches must not share it between origins.
    res.vary('Origin');

    const origin = req.get('Origin');
    if (!origin || !allowed.has(origin)) {
      next();
      return;
    }

    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Expose-Headers', EXPOSED_HEADERS);

    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', ALLOWED_METHODS);
      res.set('Access-Control-Allow-Headers', ALLOWED_HEADERS);
      res.set('Access-Control-Max-Age', PREFLIGHT_MAX_AGE_SECONDS);
      res.status(204).end();
      return;
    }
    next();
  };
}

module.exports = { cors };
