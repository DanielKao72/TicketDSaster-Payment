const { Logger } = require('../../ports/outbound/Logger');

class NoopLogger extends Logger {
  debug() {}
  info() {}
  warn() {}
  error() {}
  fatal() {}
}

module.exports = { NoopLogger };
