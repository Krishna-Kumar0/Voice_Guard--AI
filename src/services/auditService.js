import { z } from 'zod';

import { auditCall, AuditPipelineError } from '../engine/auditor.js';
import { loadPolicyCatalogue } from '../engine/ruleEngine.js';
import { parseCall, validateCall } from '../schemas/call.schema.js';
import {
  computeRequestFingerprint,
  IdempotencyConflictError,
} from './auditStore.js';
import { OverloadError } from './batchProcessor.js';

export class HttpServiceError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = 'HttpServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Coordinates single-call and batch audit execution across validation,
 * idempotency/in-flight coalescing, bounded global scheduling, storage, and metrics.
 */
export function createAuditService({
  config,
  auditStore,
  batchProcessor,
  metricsService,
  auditRunner = auditCall,
  policyCatalogue = null,
  semanticOverrides = {},
}) {
  const loadedCatalogue = policyCatalogue || loadPolicyCatalogue();
  const schemaOptions = {
    maxTranscriptTurns: config.MAX_TRANSCRIPT_TURNS,
    maxCallEvents: config.MAX_CALL_EVENTS,
    maxTurnLength: config.MAX_TURN_LENGTH,
  };

  function getTrustedAuditOptions() {
    return {
      mode: config.AUDIT_MODE,
      policyCatalogue: loadedCatalogue,
      schemaOptions,
      apiKey: config.GEMINI_API_KEY,
      model: config.GEMINI_MODEL,
      timeoutMs: config.LLM_TIMEOUT_MS,
      maxRetries: config.LLM_MAX_RETRIES,
      ...semanticOverrides,
    };
  }

  async function executeSingleAudit(rawCallInput, { idempotencyKey = null } = {}) {
    const requestStart = performance.now();
    metricsService.recordSubmission();

    let validatedCall;
    try {
      validatedCall = parseCall(rawCallInput, schemaOptions);
    } catch (error) {
      metricsService.recordInvalidInput();
      throw new HttpServiceError(400, 'INVALID_CALL_INPUT', error.message);
    }

    const trustedOptions = getTrustedAuditOptions();
    const payloadHash = computeRequestFingerprint(validatedCall, {
      policyVersion: loadedCatalogue.catalogue.version,
      evaluationMode: trustedOptions.mode,
      model: trustedOptions.model,
    });

    let lookup;
    try {
      lookup = auditStore.lookupOrJoin({
        idempotencyHeaderKey: idempotencyKey,
        contentKey: payloadHash,
        payloadHash,
      });
    } catch (error) {
      if (error instanceof IdempotencyConflictError) {
        metricsService.recordIdempotencyConflict();
      }
      throw error;
    }

    if (lookup.hit) {
      if (lookup.report) {
        metricsService.recordDuplicateReuse({
          requestDurationMs: Number((performance.now() - requestStart).toFixed(3)),
        });
        return { report: lookup.report, reused: true };
      }

      // Join identical in-flight execution without double-scheduling or double-storing
      const report = await lookup.inFlightPromise;
      metricsService.recordDuplicateReuse({
        requestDurationMs: Number((performance.now() - requestStart).toFixed(3)),
      });
      return { report, reused: true };
    }

    const keys = lookup.keys;
    const executionPromise = (async () => {
      try {
        const report = await batchProcessor.submit(async ({ queueWaitMs }) => {
          const auditReport = await auditRunner(validatedCall, trustedOptions);
          // Do not cache incomplete live audits so callers can retry after transient Gemini failures
          const isIncompleteLiveAudit =
            auditReport.evaluationMode === 'live' &&
            (auditReport.evaluationCoverage?.semanticEvaluation === 'FAILED' ||
              (auditReport.processingErrors?.length || 0) > 0);
          await auditStore.saveReport(auditReport, {
            keys: isIncompleteLiveAudit ? [] : keys,
            payloadHash: isIncompleteLiveAudit ? null : payloadHash,
          });
          metricsService.recordCompletedAudit(auditReport, {
            queueWaitMs,
            requestDurationMs: Number((performance.now() - requestStart).toFixed(3)),
          });
          return auditReport;
        });
        return report;
      } catch (error) {
        if (!(error instanceof OverloadError)) {
          metricsService.recordInfrastructureFailure();
        }
        throw error;
      } finally {
        auditStore.clearInFlight(keys);
      }
    })();

    auditStore.registerInFlight(keys, payloadHash, executionPromise);
    const report = await executionPromise;
    return { report, reused: false };
  }

  async function executeBatchAudit(batchPayload) {
    if (!batchProcessor.getState().acceptingWork) {
      metricsService.recordOverloadRejection();
      throw new OverloadError(
        'SERVER_SHUTTING_DOWN',
        'Server is shutting down and not accepting new batch audit requests.',
        503
      );
    }

    const batchEnvelopeSchema = z.object({
      calls: z
        .array(z.unknown())
        .min(1, 'Batch request must contain at least 1 call')
        .max(
          config.MAX_BATCH_SIZE,
          `Batch size must not exceed MAX_BATCH_SIZE (${config.MAX_BATCH_SIZE})`
        ),
    });

    const parsedEnvelope = batchEnvelopeSchema.safeParse(batchPayload);
    if (!parsedEnvelope.success) {
      metricsService.recordInvalidInput();
      const firstIssue = parsedEnvelope.error.issues[0];
      const isTooLarge = firstIssue?.code === 'too_big';
      throw new HttpServiceError(
        400,
        isTooLarge ? 'BATCH_TOO_LARGE' : 'INVALID_BATCH_REQUEST',
        parsedEnvelope.error.issues.map((i) => i.message).join('; ')
      );
    }

    const rawCalls = parsedEnvelope.data.calls;

    // Schedule each call individually via the global bounded queue while preserving input order
    const itemPromises = rawCalls.map(async (rawItem, index) => {
      const candidateCallId =
        rawItem && typeof rawItem === 'object' && typeof rawItem.callId === 'string'
          ? rawItem.callId
          : null;

      const precheck = validateCall(rawItem, schemaOptions);
      if (!precheck.success) {
        metricsService.recordSubmission();
        metricsService.recordInvalidInput();
        const details = precheck.error.issues
          .map((i) => `${i.path.join('.') || 'call'}: ${i.message}`)
          .join('; ');
        return {
          index,
          callId: candidateCallId,
          outcome: 'INVALID_INPUT',
          reused: false,
          report: null,
          error: {
            code: 'INVALID_CALL_INPUT',
            message: details,
          },
        };
      }

      try {
        const { report, reused } = await executeSingleAudit(rawItem);
        return {
          index,
          callId: report.callId,
          outcome: reused ? 'REUSED' : 'AUDITED',
          reused,
          report,
          error: null,
        };
      } catch (error) {
        let code = 'INTERNAL_AUDIT_ERROR';
        let message = 'Failed to complete call audit';
        let outcome = 'FAILED';

        if (error instanceof IdempotencyConflictError) {
          code = error.code;
          message = error.message;
          outcome = 'CONFLICT';
        } else if (error instanceof OverloadError) {
          code = error.code;
          message = error.message;
        } else if (error instanceof HttpServiceError) {
          code = error.code;
          message = error.message;
          if (error.statusCode === 400) {
            outcome = 'INVALID_INPUT';
          }
        } else if (error instanceof AuditPipelineError) {
          code = error.code;
          message = error.message;
        }

        return {
          index,
          callId: candidateCallId,
          outcome,
          reused: false,
          report: null,
          error: { code, message },
        };
      }
    });

    const results = await Promise.all(itemPromises);
    results.sort((a, b) => a.index - b.index);

    const summary = {
      totalItems: results.length,
      auditedCount: results.filter((r) => r.outcome === 'AUDITED').length,
      reusedCount: results.filter((r) => r.outcome === 'REUSED').length,
      passCount: results.filter((r) => r.report?.status === 'PASS').length,
      failCount: results.filter((r) => r.report?.status === 'FAIL').length,
      reviewCount: results.filter((r) => r.report?.status === 'REVIEW').length,
      invalidCount: results.filter((r) => r.outcome === 'INVALID_INPUT').length,
      conflictCount: results.filter((r) => r.outcome === 'CONFLICT').length,
      failedCount: results.filter((r) => r.outcome === 'FAILED').length,
    };

    return { summary, results };
  }

  return {
    executeSingleAudit,
    executeBatchAudit,
    getPolicyCatalogue: () => loadedCatalogue.catalogue,
    getAuditById: (auditId) => auditStore.getByAuditId(auditId),
    getMetricsSnapshot: () =>
      metricsService.getSnapshot({
        concurrencyState: batchProcessor.getState(),
        limits: {
          auditMode: config.AUDIT_MODE,
          auditConcurrency: config.AUDIT_CONCURRENCY,
          maxPendingAudits: config.MAX_PENDING_AUDITS,
          maxBatchSize: config.MAX_BATCH_SIZE,
          maxTranscriptTurns: config.MAX_TRANSCRIPT_TURNS,
          maxTurnLength: config.MAX_TURN_LENGTH,
          requestBodyLimit: config.REQUEST_BODY_LIMIT,
          auditStoreMaxRecords: config.AUDIT_STORE_MAX_RECORDS,
          idempotencyTtlMs: config.IDEMPOTENCY_TTL_MS,
        },
      }),
  };
}
