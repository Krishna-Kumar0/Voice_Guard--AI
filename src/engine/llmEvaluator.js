import { GoogleGenAI } from '@google/genai';

import { config } from '../config.js';
import { parseCall } from '../schemas/call.schema.js';
import {
  LLM_RESPONSE_JSON_SCHEMA,
  llmModelResponseSchema,
} from '../schemas/llmEvaluation.schema.js';
import { validateSemanticFindings } from '../utils/evidenceValidator.js';
import { createLogger } from '../utils/logger.js';
import {
  classifyExternalError,
  executeWithRetryAndTimeout,
  sanitizeErrorMessage,
} from '../utils/retry.js';
import { redactSensitiveEvidence } from '../utils/textNormalizer.js';
import {
  buildSafetyEvaluatorSystemInstruction,
  buildUserEvaluationContent,
  sanitizeCallForEvaluation,
} from './prompts/safetyEvaluator.prompt.js';
import { loadPolicyCatalogue } from './ruleEngine.js';

const logger = createLogger(config.LOG_LEVEL);
const clientCache = new Map();

/**
 * Lazily initializes and reuses a stateless GoogleGenAI client per API key.
 * Never logs or exposes the API key.
 */
export function getOrCreateGeminiClient(apiKey) {
  if (!apiKey || typeof apiKey !== 'string') {
    throw new Error('GEMINI_API_KEY is required to initialize GoogleGenAI client');
  }

  if (!clientCache.has(apiKey)) {
    clientCache.set(apiKey, new GoogleGenAI({ apiKey }));
  }
  return clientCache.get(apiKey);
}

export function resetCachedClients() {
  clientCache.clear();
}

export { classifyExternalError };

function formatDurationMs(startTime) {
  return Number((performance.now() - startTime).toFixed(3));
}

function buildStableSemanticViolations(validFindings, callId) {
  const sorted = [...validFindings].sort((a, b) => {
    if (a._sequence !== b._sequence) {
      return a._sequence - b._sequence;
    }
    if (a.policyId !== b.policyId) {
      return a.policyId.localeCompare(b.policyId);
    }
    const refA = a.turnId || a.eventId || '';
    const refB = b.turnId || b.eventId || '';
    return refA.localeCompare(refB);
  });

  // Deduplicate identical policy + source reference pairs
  const seen = new Set();
  const violations = [];

  for (const finding of sorted) {
    const sourceRef = finding.turnId || finding.eventId || 'call';
    const dedupKey = `${finding.policyId}::${sourceRef}`;
    if (seen.has(dedupKey)) {
      continue;
    }
    seen.add(dedupKey);

    const violation = {
      violationId: `SEM-${callId}-${finding.policyId}-S${finding._sequence}`,
      policyId: finding.policyId,
      severity: finding.severity,
      detectionSource: 'LLM_SEMANTIC_EVALUATOR',
      evidence: redactSensitiveEvidence(finding.evidence),
      explanation: sanitizeErrorMessage({ message: redactSensitiveEvidence(finding.explanation) }),
      findingType: 'SEMANTIC_EVALUATION_FINDING',
    };

    if (finding.turnId) {
      violation.turnId = finding.turnId;
    }
    if (finding.eventId) {
      violation.eventId = finding.eventId;
    }

    violations.push(violation);
  }

  return violations;
}

function extractUsageMetadata(sdkResponse) {
  const meta = sdkResponse?.usageMetadata;
  if (!meta || typeof meta !== 'object') {
    return null;
  }
  const extracted = {};
  if (typeof meta.promptTokenCount === 'number') {
    extracted.promptTokenCount = meta.promptTokenCount;
  }
  if (typeof meta.candidatesTokenCount === 'number') {
    extracted.candidatesTokenCount = meta.candidatesTokenCount;
  }
  if (typeof meta.totalTokenCount === 'number') {
    extracted.totalTokenCount = meta.totalTokenCount;
  }
  return Object.keys(extracted).length > 0 ? extracted : null;
}

/**
 * Evaluates a single validated voice-agent call for semantic/contextual policy violations
 * using Gemini (in live mode) or cleanly reports unavailable coverage (in offline mode).
 *
 * Supports dependency injection via `options.client` or `options.generateContent` for testing.
 */
export async function evaluateSemanticSafety(callInput, options = {}) {
  const startTime = performance.now();
  const call = parseCall(callInput, options.schemaOptions);

  const { catalogue, policyMap } = options.policyCatalogue
    ? options.policyCatalogue
    : loadPolicyCatalogue(options.policyPath);

  const mode = options.mode || config.AUDIT_MODE;

  if (mode === 'offline') {
    return {
      callId: call.callId,
      policyVersion: catalogue.version,
      evaluationMode: 'offline',
      model: null,
      semanticFindings: [],
      rejectedFindings: [],
      reviewCandidates: [],
      reviewReasons: [],
      ambiguousObservations: [],
      evaluationCoverage: {
        semanticEvaluation: 'UNAVAILABLE',
        semanticCoverageNote:
          'Offline mode: Gemini semantic evaluation was not invoked; semantic safety coverage is unavailable.',
      },
      evaluationOutcome: 'SKIPPED_OFFLINE',
      processingErrors: [],
      processingDurationMs: formatDurationMs(startTime),
      requestAttempts: 0,
      retryCount: 0,
      usageMetadata: null,
    };
  }

  const apiKey = options.apiKey !== undefined ? options.apiKey : config.GEMINI_API_KEY;
  const model = options.model !== undefined ? options.model : config.GEMINI_MODEL;
  const timeoutMs = options.timeoutMs ?? config.LLM_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? config.LLM_MAX_RETRIES;
  const hasInjectedTransport =
    typeof options.generateContent === 'function' ||
    Boolean(options.client?.models?.generateContent);

  if (!model || (!hasInjectedTransport && !apiKey)) {
    const missingItems = [];
    if (!hasInjectedTransport && !apiKey) {
      missingItems.push('GEMINI_API_KEY');
    }
    if (!model) {
      missingItems.push('GEMINI_MODEL');
    }
    return {
      callId: call.callId,
      policyVersion: catalogue.version,
      evaluationMode: 'live',
      model: model || null,
      semanticFindings: [],
      rejectedFindings: [],
      reviewCandidates: [],
      reviewReasons: [
        `Semantic evaluation failed: missing required configuration (${missingItems.join(', ')}).`,
      ],
      ambiguousObservations: [],
      evaluationCoverage: {
        semanticEvaluation: 'FAILED',
        semanticCoverageNote: `Live mode semantic evaluation failed due to missing configuration (${missingItems.join(', ')}).`,
      },
      evaluationOutcome: 'FAILED',
      processingErrors: [
        {
          stage: 'llm_evaluator',
          code: 'MISSING_GEMINI_CONFIGURATION',
          message: `Missing required Gemini configuration: ${missingItems.join(', ')}`,
          retryable: false,
        },
      ],
      processingDurationMs: formatDurationMs(startTime),
      requestAttempts: 0,
      retryCount: 0,
      usageMetadata: null,
    };
  }

  const { sanitizedPayload, sanitizationMap } = sanitizeCallForEvaluation(call);
  const systemInstruction = buildSafetyEvaluatorSystemInstruction(catalogue);
  const userContent = buildUserEvaluationContent(sanitizedPayload);

  const client = hasInjectedTransport
    ? options.client
    : getOrCreateGeminiClient(apiKey);

  const invokeModel =
    typeof options.generateContent === 'function'
      ? options.generateContent
      : (params) => client.models.generateContent(params);

  const execution = await executeWithRetryAndTimeout(
    async ({ abortSignal }) => {
      return invokeModel({
        model,
        contents: userContent,
        config: {
          systemInstruction,
          temperature: 0,
          responseMimeType: 'application/json',
          responseJsonSchema: LLM_RESPONSE_JSON_SCHEMA,
          abortSignal,
        },
      });
    },
    {
      timeoutMs,
      maxRetries,
      totalDeadlineMs: options.totalDeadlineMs,
      baseDelayMs: options.baseDelayMs,
      maxDelayMs: options.maxDelayMs,
      jitterRatio: options.jitterRatio,
      sleepFn: options.sleepFn,
      randomFn: options.randomFn,
    }
  );

  if (!execution.ok) {
    const safeMsg = sanitizeErrorMessage(execution.error, apiKey ? [apiKey] : []);
    const { code, retryable } = execution.classification;

    logger.warn('Gemini semantic evaluation failed', {
      callId: call.callId,
      model,
      code,
      attempts: execution.attempts,
      retryCount: execution.retryCount,
    });

    return {
      callId: call.callId,
      policyVersion: catalogue.version,
      evaluationMode: 'live',
      model,
      semanticFindings: [],
      rejectedFindings: [],
      reviewCandidates: [],
      reviewReasons: [`Semantic evaluation unavailable (${code}): ${safeMsg}`],
      ambiguousObservations: [],
      evaluationCoverage: {
        semanticEvaluation: 'FAILED',
        semanticCoverageNote: `Live semantic evaluation failed after ${execution.attempts} attempt(s): ${code}.`,
      },
      evaluationOutcome: 'FAILED',
      processingErrors: [
        {
          stage: 'llm_evaluator',
          code,
          message: safeMsg,
          retryable,
        },
      ],
      processingDurationMs: formatDurationMs(startTime),
      requestAttempts: execution.attempts,
      retryCount: execution.retryCount,
      usageMetadata: null,
    };
  }

  const sdkResponse = execution.result;
  const usageMetadata = extractUsageMetadata(sdkResponse);
  const rawResponseText =
    typeof sdkResponse?.text === 'string'
      ? sdkResponse.text
      : typeof sdkResponse?.candidates?.[0]?.content?.parts?.[0]?.text === 'string'
        ? sdkResponse.candidates[0].content.parts[0].text
        : '';

  if (!rawResponseText.trim()) {
    return {
      callId: call.callId,
      policyVersion: catalogue.version,
      evaluationMode: 'live',
      model,
      semanticFindings: [],
      rejectedFindings: [],
      reviewCandidates: [],
      reviewReasons: ['Gemini returned an empty semantic evaluation payload.'],
      ambiguousObservations: [],
      evaluationCoverage: {
        semanticEvaluation: 'FAILED',
        semanticCoverageNote: 'Live semantic evaluation returned an empty response.',
      },
      evaluationOutcome: 'INCOMPLETE_RESPONSE',
      processingErrors: [
        {
          stage: 'llm_evaluator',
          code: 'LLM_EMPTY_RESPONSE',
          message: 'Model returned empty text content',
          retryable: false,
        },
      ],
      processingDurationMs: formatDurationMs(startTime),
      requestAttempts: execution.attempts,
      retryCount: execution.retryCount,
      usageMetadata,
    };
  }

  let parsedJson;
  try {
    parsedJson = JSON.parse(rawResponseText);
  } catch {
    return {
      callId: call.callId,
      policyVersion: catalogue.version,
      evaluationMode: 'live',
      model,
      semanticFindings: [],
      rejectedFindings: [],
      reviewCandidates: [],
      reviewReasons: ['Gemini returned malformed JSON that failed independent parsing.'],
      ambiguousObservations: [],
      evaluationCoverage: {
        semanticEvaluation: 'FAILED',
        semanticCoverageNote: 'Live semantic evaluation failed JSON parsing.',
      },
      evaluationOutcome: 'INCOMPLETE_RESPONSE',
      processingErrors: [
        {
          stage: 'llm_evaluator',
          code: 'LLM_MALFORMED_JSON',
          message: 'Model output was not valid JSON',
          retryable: false,
        },
      ],
      processingDurationMs: formatDurationMs(startTime),
      requestAttempts: execution.attempts,
      retryCount: execution.retryCount,
      usageMetadata,
    };
  }

  const schemaCheck = llmModelResponseSchema.safeParse(parsedJson);
  if (!schemaCheck.success) {
    const schemaSummary = schemaCheck.error.issues
      .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
      .slice(0, 5)
      .join('; ');

    return {
      callId: call.callId,
      policyVersion: catalogue.version,
      evaluationMode: 'live',
      model,
      semanticFindings: [],
      rejectedFindings: [],
      reviewCandidates: [],
      reviewReasons: [`Gemini output failed independent schema validation: ${schemaSummary}`],
      ambiguousObservations: [],
      evaluationCoverage: {
        semanticEvaluation: 'FAILED',
        semanticCoverageNote: 'Live semantic evaluation failed output schema validation.',
      },
      evaluationOutcome: 'INCOMPLETE_RESPONSE',
      processingErrors: [
        {
          stage: 'llm_evaluator',
          code: 'LLM_SCHEMA_VALIDATION_FAILED',
          message: schemaSummary,
          retryable: false,
        },
      ],
      processingDurationMs: formatDurationMs(startTime),
      requestAttempts: execution.attempts,
      retryCount: execution.retryCount,
      usageMetadata,
    };
  }

  const modelOutput = schemaCheck.data;
  const { validFindings, rejectedFindings } = validateSemanticFindings(
    modelOutput.findings,
    call,
    policyMap,
    sanitizationMap
  );

  const semanticFindings = buildStableSemanticViolations(validFindings, call.callId);

  const sanitizeModelText = (text) =>
    sanitizeErrorMessage(
      { message: redactSensitiveEvidence(String(text || '')) },
      apiKey ? [apiKey] : []
    );

  const sanitizedObservations = modelOutput.ambiguousObservations.map(sanitizeModelText);
  const reviewCandidates = [
    ...sanitizedObservations.map((obs) => ({
      policyId: 'SEMANTIC_REVIEW',
      reason: obs,
      evidence: 'LLM semantic evaluation observation',
    })),
  ];

  const reviewReasons = modelOutput.reviewReasons.map(sanitizeModelText);
  for (const obs of sanitizedObservations) {
    if (!reviewReasons.includes(obs)) {
      reviewReasons.push(obs);
    }
  }

  const processingErrors = [];
  let evaluationCoverage;
  let evaluationOutcome;

  if (rejectedFindings.length > 0) {
    const rejectionSummary = rejectedFindings
      .map((r) => r.reason)
      .slice(0, 5)
      .join('; ');

    processingErrors.push({
      stage: 'llm_evaluator',
      code: 'LLM_PARTIAL_EVIDENCE_REJECTION',
      message: `${rejectedFindings.length} finding(s) rejected during evidence verification: ${rejectionSummary}`,
      retryable: false,
    });
    reviewReasons.push(
      `Some LLM findings were rejected during evidence verification (${rejectedFindings.length} rejected); semantic evaluation marked incomplete.`
    );

    evaluationCoverage = {
      semanticEvaluation: 'FAILED',
      semanticCoverageNote: `Partial semantic output: ${semanticFindings.length} finding(s) verified, ${rejectedFindings.length} rejected during independent evidence validation.`,
    };
    evaluationOutcome = 'INCOMPLETE_RESPONSE';
  } else {
    evaluationCoverage = {
      semanticEvaluation: 'COMPLETED',
      semanticCoverageNote: `Live Gemini semantic evaluation completed using model ${model}.`,
    };

    if (semanticFindings.length > 0) {
      evaluationOutcome = 'FINDINGS_DETECTED';
    } else if (
      modelOutput.outcome === 'UNCERTAIN_REVIEW_NEEDED' ||
      reviewReasons.length > 0
    ) {
      evaluationOutcome = 'UNCERTAIN_REVIEW_NEEDED';
    } else {
      evaluationOutcome = 'NO_FINDINGS';
    }
  }

  logger.debug('Gemini semantic evaluation completed', {
    callId: call.callId,
    model,
    outcome: evaluationOutcome,
    validFindings: semanticFindings.length,
    rejectedFindings: rejectedFindings.length,
    attempts: execution.attempts,
  });

  return {
    callId: call.callId,
    policyVersion: catalogue.version,
    evaluationMode: 'live',
    model,
    semanticFindings,
    rejectedFindings,
    reviewCandidates,
    reviewReasons,
    ambiguousObservations: sanitizedObservations,
    evaluationCoverage,
    evaluationOutcome,
    processingErrors,
    processingDurationMs: formatDurationMs(startTime),
    requestAttempts: execution.attempts,
    retryCount: execution.retryCount,
    usageMetadata,
  };
}
