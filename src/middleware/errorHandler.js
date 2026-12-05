import { AuditPipelineError } from '../engine/auditor.js';
import { IdempotencyConflictError } from '../services/auditStore.js';
import { OverloadError } from '../services/batchProcessor.js';
import { HttpServiceError } from '../services/auditService.js';
import { createLogger } from '../utils/logger.js';
import { sanitizeErrorMessage } from '../utils/retry.js';

const logger = createLogger();

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: 'ROUTE_NOT_FOUND',
      message: `Route ${req.method} ${req.path} was not found.`,
      correlationId: req.correlationId || null,
    },
  });
}

export function errorHandler(err, req, res, _next) {
  const correlationId = req.correlationId || null;

  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
    return res.status(400).json({
      error: {
        code: 'MALFORMED_JSON',
        message: 'Request body contains malformed JSON.',
        correlationId,
      },
    });
  }

  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request payload exceeds the configured REQUEST_BODY_LIMIT.',
        correlationId,
      },
    });
  }

  if (
    err instanceof HttpServiceError ||
    err instanceof IdempotencyConflictError ||
    err instanceof OverloadError
  ) {
    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: sanitizeErrorMessage(err),
        correlationId,
      },
    });
  }

  if (err instanceof AuditPipelineError) {
    const statusCode = err.code === 'INVALID_CALL_INPUT' ? 400 : 500;
    return res.status(statusCode).json({
      error: {
        code: err.code,
        message:
          statusCode === 400
            ? sanitizeErrorMessage(err)
            : 'Audit pipeline failed to produce a verified report.',
        correlationId,
      },
    });
  }

  logger.error('Unhandled HTTP request error', {
    correlationId,
    method: req.method,
    path: req.path,
    errorName: err?.name || 'Error',
    errorMessage: sanitizeErrorMessage(err),
  });

  return res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected internal server error occurred.',
      correlationId,
    },
  });
}
