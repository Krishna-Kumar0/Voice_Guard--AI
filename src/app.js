import crypto from 'node:crypto';
import express from 'express';

import { config as defaultConfig } from './config.js';
import { loadPolicyCatalogue } from './engine/ruleEngine.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createAuditRoutes } from './routes/audit.routes.js';
import { createAuditService } from './services/auditService.js';
import { createAuditStore } from './services/auditStore.js';
import { createBatchProcessor } from './services/batchProcessor.js';
import { createMetricsService } from './services/metricsService.js';
import { createLogger } from './utils/logger.js';

/**
 * Constructs an isolated Express application instance with its own
 * bounded concurrency pool, audit store, and operational metrics.
 * Note: Initial local evaluation server is unauthenticated and intended
 * for local/controlled evaluation, not exposed multi-tenant production use.
 */
export function createApp(options = {}) {
  const appConfig = options.config || defaultConfig;
  const logger = options.logger || createLogger(appConfig.LOG_LEVEL);
  const policyCatalogue = options.policyCatalogue || loadPolicyCatalogue(options.policyPath);

  const metricsService =
    options.metricsService ||
    createMetricsService({ maxLatencySamples: options.maxLatencySamples ?? 1000 });

  const auditStore =
    options.auditStore ||
    createAuditStore({
      maxRecords: appConfig.AUDIT_STORE_MAX_RECORDS,
      idempotencyTtlMs: appConfig.IDEMPOTENCY_TTL_MS,
      persistPath: appConfig.AUDIT_STORE_PERSIST_PATH || null,
    });

  const batchProcessor =
    options.batchProcessor ||
    createBatchProcessor({
      maxConcurrency: appConfig.AUDIT_CONCURRENCY,
      maxPending: appConfig.MAX_PENDING_AUDITS,
      metricsService,
    });

  const auditService =
    options.auditService ||
    createAuditService({
      config: appConfig,
      auditStore,
      batchProcessor,
      metricsService,
      auditRunner: options.auditRunner,
      policyCatalogue,
      semanticOverrides: options.semanticOverrides || {},
    });

  const app = express();
  app.disable('x-powered-by');

  // Correlation ID + sanitized request logging (never logs raw bodies/transcripts)
  app.use((req, res, next) => {
    const start = performance.now();
    const headerCorrelation = req.get('x-request-id');
    const correlationId =
      typeof headerCorrelation === 'string' && headerCorrelation.trim().length > 0
        ? headerCorrelation.trim()
        : crypto.randomUUID();

    req.correlationId = correlationId;
    res.setHeader('X-Request-Id', correlationId);

    res.on('finish', () => {
      const durationMs = Number((performance.now() - start).toFixed(2));
      logger.debug('HTTP request completed', {
        correlationId,
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        durationMs,
      });
    });

    next();
  });

  app.use(express.json({ limit: appConfig.REQUEST_BODY_LIMIT }));

  app.get('/health', (_req, res) => {
    const procState = batchProcessor.getState();
    res.status(200).json({
      status: 'ok',
      service: 'voiceguard-ai',
      auditMode: appConfig.AUDIT_MODE,
      policyVersion: policyCatalogue.catalogue.version,
      acceptingWork: procState.acceptingWork,
      activeOperations: procState.activeOperations,
      pendingOperations: procState.pendingOperations,
    });
  });

  app.use('/api/v1', createAuditRoutes({ auditService }));
  app.use(notFoundHandler);
  app.use(errorHandler);

  async function shutdown(timeoutMs = appConfig.SHUTDOWN_TIMEOUT_MS) {
    const drainResult = await batchProcessor.drain(timeoutMs);
    await auditStore.flush();
    return drainResult;
  }

  app.locals.voiceguard = {
    config: appConfig,
    auditStore,
    batchProcessor,
    metricsService,
    auditService,
    shutdown,
  };

  return app;
}
