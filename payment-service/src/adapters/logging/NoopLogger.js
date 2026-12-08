const { Logger } = require('../../ports/outbound/Logger');

// Logger that discards everything: the default of buildApp() when no logger is
// injected (tests that don't assert on logs).
class NoopLogger extends Logger {
  debug() {}

  info() {}

  warn() {}

  error() {}

  fatal() {}
}

module.exports = { NoopLogger };
