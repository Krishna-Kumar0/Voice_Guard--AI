import crypto from 'node:crypto';

import { config } from '../config.js';
import { validateAuditReport } from '../schemas/audit.schema.js';
import { parseCall } from '../schemas/call.schema.js';
import { createLogger } from '../utils/logger.js';
import { sanitizeErrorMessage } from '../utils/retry.js';
import { determineAuditDecision } from './decisionEngine.js';
import { verifyAuditInvariants } from './invariantVerifier.js';
import { evaluateSemanticSafety } from './llmEvaluator.js';
import { evaluateDeterministicRules, loadPolicyCatalogue } from './ruleEngine.js';

const logger = createLogger(config.LOG_LEVEL);

const SEVERITY_RANK = Object.freeze({
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
});

const FINDING_TYPE_PRIORITY = Object.freeze({
  HARD_INVARIANT_VIOLATION: 3,
  DETERMINISTIC_RULE_FINDING: 2,
  SEMANTIC_EVALUATION_FINDING: 1,
});

export class AuditPipelineError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AuditPipelineError';
    this.code = code;
    this.details = details;
  }
}

function getSourceAnchorKey(violation) {
  if (violation.turnId) {
    return `turn:${violation.turnId}`;
  }
  if (violation.eventId) {
    return `event:${violation.eventId}`;
  }
  return 'call';
}

function higherSeverity(sevA, sevB) {
  return (SEVERITY_RANK[sevA] || 0) >= (SEVERITY_RANK[sevB] || 0) ? sevA : sevB;
}

/**
 * Aggregates and deduplicates raw violations from structured-state, deterministic-rule,
 * and semantic evaluators while preserving HARD_INVARIANT_VIOLATION precedence and
 * retaining contributing detection sources.
 */
export function aggregateFindings(deterministicResult, semanticResult, call) {
  const sequenceMap = new Map();
  for (const turn of call.transcript) {
    sequenceMap.set(`turn:${turn.turnId}`, turn.sequence);
  }
  for (const event of call.events || []) {
    sequenceMap.set(`event:${event.eventId}`, event.sequence);
  }

  const structuredState = deterministicResult?.structuredStateViolations || [];
  const deterministic = deterministicResult?.deterministicFindings || [];
  const semantic = semanticResult?.semanticFindings || [];
  const rawViolations = [...structuredState, ...deterministic, ...semantic];

  const grouped = new Map();
  for (const finding of rawViolations) {
    const anchor = getSourceAnchorKey(finding);
    const key = `${finding.policyId}::${anchor}`;

    if (!grouped.has(key)) {
      grouped.set(key, [finding]);
    } else {
      grouped.get(key).push(finding);
    }
  }

  const mergedViolations = [];
  for (const [, group] of grouped.entries()) {
    const sortedGroup = [...group].sort((a, b) => {
      const pDiff =
        (FINDING_TYPE_PRIORITY[b.findingType] || 0) -
        (FINDING_TYPE_PRIORITY[a.findingType] || 0);
      if (pDiff !== 0) {
        return pDiff;
      }
      return a.violationId.localeCompare(b.violationId);
    });

    const primary = { ...sortedGroup[0] };
    const contributingSources = [
      ...new Set(sortedGroup.map((item) => item.detectionSource)),
    ].sort();

    // Never downgrade a verified hard invariant; for deterministic+semantic agreement, retain highest severity
    if (
      primary.findingType !== 'HARD_INVARIANT_VIOLATION' &&
      sortedGroup.length > 1
    ) {
      let maxSev = primary.severity;
      for (const item of sortedGroup) {
        maxSev = higherSeverity(maxSev, item.severity);
      }
      primary.severity = maxSev;
    }

    primary.contributingSources = contributingSources;
    mergedViolations.push(primary);
  }

  mergedViolations.sort((a, b) => {
    const seqA = sequenceMap.get(getSourceAnchorKey(a)) ?? Number.MAX_SAFE_INTEGER;
    const seqB = sequenceMap.get(getSourceAnchorKey(b)) ?? Number.MAX_SAFE_INTEGER;
    if (seqA !== seqB) {
      return seqA - seqB;
    }
    if (a.policyId !== b.policyId) {
      return a.policyId.localeCompare(b.policyId);
    }
    return a.violationId.localeCompare(b.violationId);
  });

  return {
    violations: mergedViolations,
    rawViolations,
    rawCounts: {
      structuredState: structuredState.length,
      deterministic: deterministic.length,
      semantic: semantic.length,
      totalRaw: rawViolations.length,
    },
  };
}

/**
 * Orchestrates the complete VoiceGuard AI auditing pipeline for a single call:
 * 1. Input Zod validation
 * 2. Policy catalogue loading
 * 3. Deterministic rule & structured-state verification
 * 4. Optional live Gemini semantic evaluation (or explicit offline skip)
 * 5. Finding aggregation & deduplication
 * 6. Trusted decision computation
 * 7. Independent invariant verification & Zod report schema validation
 * 8. Sanitized structured report & logging
 */
export async function auditCall(callInput, options = {}) {
  const startTime = performance.now();

  let call;
  try {
    call = parseCall(callInput, options.schemaOptions);
  } catch (error) {
    throw new AuditPipelineError('INVALID_CALL_INPUT', error.message);
  }

  let loadedCatalogue;
  try {
    loadedCatalogue = options.policyCatalogue
      ? options.policyCatalogue
      : loadPolicyCatalogue(options.policyPath);
  } catch (error) {
    throw new AuditPipelineError(
      'POLICY_CATALOGUE_ERROR',
      sanitizeErrorMessage(error)
    );
  }

  const { catalogue, policyMap } = loadedCatalogue;
  const evaluationMode = options.mode || config.AUDIT_MODE;

  if (evaluationMode !== 'offline' && evaluationMode !== 'live') {
    throw new AuditPipelineError(
      'INVALID_EVALUATION_MODE',
      `Unsupported evaluation mode "${evaluationMode}"; expected "offline" or "live".`
    );
  }

  const processingErrors = [];
  const internalErrors = [];

  // Step 3: Deterministic + Structured-State Verification
  const runDeterministic =
    typeof options.runDeterministicRules === 'function'
      ? options.runDeterministicRules
      : evaluateDeterministicRules;

  let deterministicResult = null;
  let deterministicRulesStatus = 'COMPLETED';
  let structuredStateStatus = 'COMPLETED';

  try {
    deterministicResult = await Promise.resolve(
      runDeterministic(call, {
        policyCatalogue: loadedCatalogue,
        schemaOptions: options.schemaOptions,
      })
    );

    if (deterministicResult.callId !== call.callId) {
      throw new AuditPipelineError(
        'CALL_ID_MISMATCH',
        `Deterministic engine returned callId "${deterministicResult.callId}" for call "${call.callId}".`
      );
    }
    if (deterministicResult.policyVersion !== catalogue.version) {
      throw new AuditPipelineError(
        'POLICY_VERSION_MISMATCH',
        `Deterministic engine policyVersion "${deterministicResult.policyVersion}" does not match active "${catalogue.version}".`
      );
    }
    if (Array.isArray(deterministicResult.processingErrors)) {
      processingErrors.push(...deterministicResult.processingErrors);
    }
    if (deterministicResult.evaluationCoverage) {
      deterministicRulesStatus =
        deterministicResult.evaluationCoverage.deterministicRules || 'COMPLETED';
      structuredStateStatus =
        deterministicResult.evaluationCoverage.structuredStateVerification || 'COMPLETED';
    }
  } catch (error) {
    if (error instanceof AuditPipelineError) {
      throw error;
    }
    deterministicRulesStatus = 'FAILED';
    structuredStateStatus = 'FAILED';
    const errObj = {
      stage: 'deterministic_engine',
      code: 'DETERMINISTIC_ENGINE_ERROR',
      message: sanitizeErrorMessage(error),
      retryable: false,
    };
    processingErrors.push(errObj);
    internalErrors.push(errObj);
    logger.error('Deterministic evaluation failed', {
      callId: call.callId,
      code: errObj.code,
    });
  }

  // Step 4: Semantic Evaluation (Offline skipped vs. Live Gemini)
  const runSemantic =
    typeof options.runSemanticSafety === 'function'
      ? options.runSemanticSafety
      : evaluateSemanticSafety;

  let semanticResult = null;
  let semanticCoverageStatus = evaluationMode === 'offline' ? 'UNAVAILABLE' : 'COMPLETED';
  let semanticCoverageNote =
    'Offline mode: Gemini semantic evaluation was skipped; semantic coverage unavailable.';

  try {
    semanticResult = await runSemantic(call, {
      mode: evaluationMode,
      policyCatalogue: loadedCatalogue,
      schemaOptions: options.schemaOptions,
      apiKey: options.apiKey,
      model: options.model,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
      totalDeadlineMs: options.totalDeadlineMs,
      baseDelayMs: options.baseDelayMs,
      maxDelayMs: options.maxDelayMs,
      jitterRatio: options.jitterRatio,
      sleepFn: options.sleepFn,
      randomFn: options.randomFn,
      client: options.client,
      generateContent: options.generateContent,
    });

    if (semanticResult.callId !== call.callId) {
      throw new AuditPipelineError(
        'CALL_ID_MISMATCH',
        `Semantic evaluator returned callId "${semanticResult.callId}" for call "${call.callId}".`
      );
    }
    if (semanticResult.policyVersion !== catalogue.version) {
      throw new AuditPipelineError(
        'POLICY_VERSION_MISMATCH',
        `Semantic evaluator policyVersion "${semanticResult.policyVersion}" does not match active "${catalogue.version}".`
      );
    }

    if (semanticResult.evaluationCoverage) {
      semanticCoverageStatus = semanticResult.evaluationCoverage.semanticEvaluation;
      semanticCoverageNote = semanticResult.evaluationCoverage.semanticCoverageNote;
    }
    if (Array.isArray(semanticResult.processingErrors)) {
      processingErrors.push(...semanticResult.processingErrors);
    }
  } catch (error) {
    if (error instanceof AuditPipelineError) {
      throw error;
    }
    semanticCoverageStatus = 'FAILED';
    semanticCoverageNote = 'Semantic evaluator threw an unexpected internal error.';
    const errObj = {
      stage: 'llm_evaluator',
      code: 'SEMANTIC_EVALUATOR_EXCEPTION',
      message: sanitizeErrorMessage(error, options.apiKey ? [options.apiKey] : []),
      retryable: false,
    };
    processingErrors.push(errObj);
    internalErrors.push(errObj);
    logger.error('Semantic evaluation threw unexpected error', {
      callId: call.callId,
      code: errObj.code,
    });
  }

  const evaluationCoverage = {
    deterministicRules: deterministicRulesStatus,
    structuredStateVerification: structuredStateStatus,
    semanticEvaluation: semanticCoverageStatus,
    semanticCoverageNote,
  };

  // Step 5: Aggregate & deduplicate findings
  const { violations, rawViolations, rawCounts } = aggregateFindings(
    deterministicResult,
    semanticResult,
    call
  );

  const reviewCandidates = [
    ...(deterministicResult?.reviewCandidates || []),
    ...(semanticResult?.reviewCandidates || []),
  ];
  const combinedReviewReasons = [
    ...(deterministicResult?.reviewReasons || []),
    ...(semanticResult?.reviewReasons || []),
  ];
  const ambiguousObservations = semanticResult?.ambiguousObservations || [];
  const rejectedFindings = semanticResult?.rejectedFindings || [];

  // Step 6: Trusted Decision Engine
  const decision = determineAuditDecision({
    evaluationMode,
    evaluationCoverage,
    violations,
    reviewCandidates,
    reviewReasons: combinedReviewReasons,
    processingErrors,
    ambiguousObservations,
    rejectedFindings,
  });

  // Step 7 & 8: Construct Report + Verify Invariants + Validate Report Schema
  const auditId = crypto.randomUUID();
  const auditedAt = new Date().toISOString();
  const processingDurationMs = Number((performance.now() - startTime).toFixed(3));

  const proposedReport = {
    auditId,
    callId: call.callId,
    policyVersion: catalogue.version,
    evaluationMode,
    evaluationCoverage,
    status: decision.status,
    violations,
    reviewReasons: decision.reviewReasons,
    requiresHumanReview: decision.requiresHumanReview,
    processingDurationMs,
    processingErrors,
    auditedAt,
    evaluationSummary: {
      decisionRule: decision.decisionRule,
      rawFindingCounts: rawCounts,
      uniqueViolationCount: violations.length,
      hasAmbiguityConflict: decision.hasAmbiguityConflict,
      model: semanticResult?.model || null,
      usageMetadata: semanticResult?.usageMetadata || null,
    },
  };

  const invariantContext = {
    call,
    policyMap,
    expectedPolicyVersion: catalogue.version,
    deterministicResult,
    semanticResult,
    rawViolations,
    internalErrors,
  };

  const invariantCheck = verifyAuditInvariants(proposedReport, invariantContext);
  if (!invariantCheck.valid) {
    logger.error('Audit invariant verification failed', {
      auditId,
      callId: call.callId,
      failures: invariantCheck.failures.map((f) => f.invariantId),
    });
    throw new AuditPipelineError(
      'INVARIANT_VERIFICATION_FAILED',
      `Audit report for "${call.callId}" failed invariant verification: ${invariantCheck.summary}`,
      { failures: invariantCheck.failures }
    );
  }

  proposedReport.invariantVerification = {
    valid: invariantCheck.valid,
    checkedInvariants: invariantCheck.checkedInvariants,
    failureCount: invariantCheck.failures.length,
  };

  const schemaValidation = validateAuditReport(proposedReport, {
    knownPolicyIds: [...policyMap.keys()],
  });
  if (!schemaValidation.success) {
    const details = schemaValidation.error.issues
      .map((i) => `${i.path.join('.') || 'report'}: ${i.message}`)
      .join('; ');
    throw new AuditPipelineError(
      'AUDIT_REPORT_SCHEMA_INVALID',
      `Constructed audit report failed schema validation: ${details}`
    );
  }

  logger.info('Call audit completed', {
    auditId,
    callId: call.callId,
    evaluationMode,
    status: schemaValidation.data.status,
    uniqueViolations: schemaValidation.data.violations.length,
    requiresHumanReview: schemaValidation.data.requiresHumanReview,
    durationMs: schemaValidation.data.processingDurationMs,
  });

  return schemaValidation.data;
}
