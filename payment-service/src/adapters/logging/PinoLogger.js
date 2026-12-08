const { Logger } = require('../../ports/outbound/Logger');

class PinoLogger extends Logger {
  #pino;

  constructor(pinoInstance) {
    super();
    this.#pino = pinoInstance;
  }

  debug(context, message) {
    this.#pino.debug(context, message);
  }

  info(context, message) {
    this.#pino.info(context, message);
  }

  warn(context, message) {
    this.#pino.warn(context, message);
  }

  error(context, message) {
    this.#pino.error(context, message);
  }

  fatal(context, message) {
    this.#pino.fatal(context, message);
  }
}

module.exports = { PinoLogger };
