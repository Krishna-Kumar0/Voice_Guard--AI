import { redactSensitiveEvidence } from './textNormalizer.js';

const LOG_LEVEL_PRIORITY = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_PATTERN =
  /^(.*?(api[_-]?key|secret|token|password|credential|auth|authorization|transcript|raw[_-]?text).*)$/i;

function sanitizeLogString(text) {
  return redactSensitiveEvidence(text)
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 300);
}

function sanitizeValue(key, value) {
  if (key && SENSITIVE_KEY_PATTERN.test(key)) {
    return '[REDACTED]';
  }
  if (typeof value === 'string') {
    return sanitizeLogString(value);
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeLogString(value.message),
    };
  }
  if (Array.isArray(value)) {
    // Avoid dumping full arrays of conversation turns into logs
    if (key && /turns|events|calls/i.test(key)) {
      return `[Array(${value.length})]`;
    }
    return value.map((item) => sanitizeValue('', item));
  }
  if (value && typeof value === 'object') {
    const sanitized = {};
    for (const [k, v] of Object.entries(value)) {
      sanitized[k] = sanitizeValue(k, v);
    }
    return sanitized;
  }
  return value;
}

/**
 * Creates a lightweight structured JSON logger that respects LOG_LEVEL
 * and redacts secrets and complete raw transcripts.
 */
export function createLogger(level = process.env.LOG_LEVEL || 'info') {
  const normalizedLevel = LOG_LEVEL_PRIORITY[level] ? level : 'info';
  const minPriority = LOG_LEVEL_PRIORITY[normalizedLevel];

  function emit(targetLevel, message, meta) {
    if (LOG_LEVEL_PRIORITY[targetLevel] < minPriority) {
      return;
    }

    const entry = {
      timestamp: new Date().toISOString(),
      level: targetLevel,
      message: String(message),
    };

    if (meta !== undefined) {
      entry.meta = sanitizeValue('', meta);
    }

    const line = JSON.stringify(entry);
    if (targetLevel === 'error') {
      console.error(line);
    } else if (targetLevel === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  return {
    level: normalizedLevel,
    debug: (message, meta) => emit('debug', message, meta),
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta),
  };
}

export const logger = createLogger();
