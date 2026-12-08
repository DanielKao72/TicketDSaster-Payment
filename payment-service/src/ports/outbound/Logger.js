const { NotImplementedError, ensurePortImplementation } = require('../Port');

class Logger {
  constructor() {
    ensurePortImplementation(this, Logger);
  }

  debug(_context, _message) {
    throw new NotImplementedError('Logger.debug');
  }

  info(_context, _message) {
    throw new NotImplementedError('Logger.info');
  }

  warn(_context, _message) {
    throw new NotImplementedError('Logger.warn');
  }

  error(_context, _message) {
    throw new NotImplementedError('Logger.error');
  }

  fatal(_context, _message) {
    throw new NotImplementedError('Logger.fatal');
  }
}

module.exports = { Logger };
