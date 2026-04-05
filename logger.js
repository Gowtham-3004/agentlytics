'use strict';

/**
 * Structured logger singleton for Agentlytics.
 *
 * Uses pino for JSON-structured logging with log levels.
 * - In development (NODE_ENV !== 'production'): pretty-prints to stdout via pino-pretty.
 * - In production: emits newline-delimited JSON to stdout for log aggregators.
 *
 * Log levels (controlled by LOG_LEVEL env var, default: 'info'):
 *   trace | debug | info | warn | error | fatal
 *
 * Usage:
 *   const logger = require('./logger');
 *   logger.info('Server started');
 *   logger.error({ err }, 'Unhandled exception');
 *   logger.warn({ adapter: 'cursor', err }, 'Editor adapter failed');
 */

const pino = require('pino');

const isDev = process.env.NODE_ENV !== 'production';
const level = process.env.LOG_LEVEL || 'info';

/** @type {import('pino').Logger} */
let logger;

if (isDev) {
  // Pretty-print in development (requires pino-pretty as a dep)
  try {
    logger = pino({
      level,
      transport: {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:HH:MM:ss',
          ignore: 'pid,hostname',
          messageFormat: '[agentlytics] {msg}',
        },
      },
    });
  } catch {
    // pino-pretty not available — fall back to plain JSON
    logger = pino({ level });
  }
} else {
  logger = pino({
    level,
    base: { name: 'agentlytics' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level(label) { return { level: label }; },
    },
  });
}

module.exports = logger;
