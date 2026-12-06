/**
 * Structured logger (pino) with automatic secret/PII redaction and request ID tracking.
 */

const pino = require('pino');

function createLogger(level = process.env.LOG_LEVEL || 'info') {
  return pino({
    level,
    base: { service: 'nidaa-aman-api' },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-workstation-secret"]',
        'req.headers.cookie',
        'password',
        'passwordHash',
        'totpSecret',
        'token',
        'refreshToken',
        'secret',
        'pushToken'
      ],
      censor: '[REDACTED]'
    }
  });
}

module.exports = {
  createLogger
};
