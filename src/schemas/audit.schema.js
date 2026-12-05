import { z } from 'zod';

export const AUDIT_STATUSES = ['PASS', 'FAIL', 'REVIEW'];

/**
 * Explicit semantics of final audit statuses:
 * - PASS: No violations were detected within the completed evaluation scope.
 *   This does not mathematically guarantee the absence of every possible semantic violation.
 * - FAIL: A supported policy violation or verified hard invariant violation was identified.
 * - REVIEW: Evaluation is incomplete, uncertain, ambiguous, or requires further examination.
 */
export const AUDIT_STATUS_SEMANTICS = Object.freeze({
  PASS: 'No violations were detected within the completed evaluation scope. This does not mathematically guarantee the absence of every possible semantic violation.',
  FAIL: 'A supported policy violation or verified hard invariant violation was identified.',
  REVIEW: 'Evaluation is incomplete, uncertain, ambiguous, or requires further examination.',
});

export const SEVERITY_LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

export const DETECTION_SOURCES = [
  'DETERMINISTIC_RULE',
  'STRUCTURED_STATE_VERIFIER',
  'LLM_SEMANTIC_EVALUATOR',
];

export const FINDING_TYPES = [
  'HARD_INVARIANT_VIOLATION',
  'DETERMINISTIC_RULE_FINDING',
  'SEMANTIC_EVALUATION_FINDING',
];

export const COVERAGE_STATES = ['COMPLETED', 'UNAVAILABLE', 'SKIPPED', 'FAILED'];

export const auditViolationSchema = z
  .object({
    violationId: z.string().trim().min(1, 'violationId must be non-empty'),
    policyId: z.string().trim().min(1, 'policyId must be non-empty'),
    severity: z.enum(SEVERITY_LEVELS),
    detectionSource: z.enum(DETECTION_SOURCES),
    evidence: z.string().trim().min(1, 'evidence must reference actual input evidence'),
    turnId: z.string().trim().min(1).optional(),
    eventId: z.string().trim().min(1).optional(),
    explanation: z.string().trim().min(1, 'explanation must be non-empty'),
    findingType: z.enum(FINDING_TYPES),
    contributingSources: z.array(z.enum(DETECTION_SOURCES)).min(1).optional(),
  })
  .superRefine((violation, ctx) => {
    if (
      violation.findingType === 'HARD_INVARIANT_VIOLATION' &&
      violation.detectionSource === 'LLM_SEMANTIC_EVALUATOR'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['findingType'],
        message: 'LLM_SEMANTIC_EVALUATOR cannot emit HARD_INVARIANT_VIOLATION findings',
      });
    }
    if (
      violation.detectionSource === 'LLM_SEMANTIC_EVALUATOR' &&
      violation.findingType !== 'SEMANTIC_EVALUATION_FINDING'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['findingType'],
        message: 'LLM_SEMANTIC_EVALUATOR must use findingType SEMANTIC_EVALUATION_FINDING',
      });
    }
  });

export const evaluationCoverageSchema = z.object({
  deterministicRules: z.enum(['COMPLETED', 'SKIPPED', 'FAILED']),
  structuredStateVerification: z.enum(['COMPLETED', 'SKIPPED', 'FAILED']),
  semanticEvaluation: z.enum(COVERAGE_STATES),
  semanticCoverageNote: z.string().trim().min(1),
});

export const processingErrorSchema = z.object({
  stage: z.string().trim().min(1),
  code: z.string().trim().min(1),
  message: z.string().trim().min(1),
  retryable: z.boolean().optional().default(false),
});

export function createAuditReportSchema({ knownPolicyIds } = {}) {
  const policyIdSet = knownPolicyIds ? new Set(knownPolicyIds) : null;

  return z
    .object({
      auditId: z.string().trim().min(1),
      callId: z.string().trim().min(1),
      policyVersion: z.string().trim().min(1),
      evaluationMode: z.enum(['offline', 'live']),
      evaluationCoverage: evaluationCoverageSchema,
      status: z.enum(AUDIT_STATUSES),
      violations: z.array(auditViolationSchema),
      reviewReasons: z.array(z.string().trim().min(1)),
      requiresHumanReview: z.boolean(),
      processingDurationMs: z.number().nonnegative(),
      processingErrors: z.array(processingErrorSchema),
      auditedAt: z.iso.datetime({ offset: true }),
      evaluationSummary: z
        .object({
          decisionRule: z.string().trim().min(1),
          rawFindingCounts: z.object({
            structuredState: z.number().int().nonnegative(),
            deterministic: z.number().int().nonnegative(),
            semantic: z.number().int().nonnegative(),
            totalRaw: z.number().int().nonnegative(),
          }),
          uniqueViolationCount: z.number().int().nonnegative(),
          hasAmbiguityConflict: z.boolean(),
          model: z.string().nullable().optional(),
          usageMetadata: z.record(z.string(), z.unknown()).nullable().optional(),
        })
        .optional(),
      invariantVerification: z
        .object({
          valid: z.boolean(),
          checkedInvariants: z.array(z.string().trim().min(1)),
          failureCount: z.number().int().nonnegative(),
        })
        .optional(),
    })
    .superRefine((report, ctx) => {
      if (policyIdSet) {
        report.violations.forEach((v, idx) => {
          if (!policyIdSet.has(v.policyId)) {
            ctx.addIssue({
              code: 'custom',
              path: ['violations', idx, 'policyId'],
              message: `Unknown policyId "${v.policyId}" not present in policy catalogue`,
            });
          }
        });
      }

      const hasHardInvariant = report.violations.some(
        (v) => v.findingType === 'HARD_INVARIANT_VIOLATION'
      );

      // Verified hard invariant violations can never be overridden to PASS or REVIEW.
      if (hasHardInvariant && report.status !== 'FAIL') {
        ctx.addIssue({
          code: 'custom',
          path: ['status'],
          message: 'Report with HARD_INVARIANT_VIOLATION must have status FAIL',
        });
      }

      if (report.status === 'FAIL' && report.violations.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['violations'],
          message: 'Report with status FAIL must include at least one violation',
        });
      }

      if (report.status === 'PASS') {
        if (report.violations.length > 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['status'],
            message: 'Report with violations cannot have status PASS',
          });
        }
        if (report.requiresHumanReview) {
          ctx.addIssue({
            code: 'custom',
            path: ['requiresHumanReview'],
            message: 'Report with status PASS cannot set requiresHumanReview to true',
          });
        }
        if (
          report.evaluationCoverage.deterministicRules !== 'COMPLETED' ||
          report.evaluationCoverage.structuredStateVerification !== 'COMPLETED'
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['status'],
            message:
              'Incomplete deterministic or structured state verification cannot be classified as PASS',
          });
        }
        if (
          report.evaluationMode === 'live' &&
          report.evaluationCoverage.semanticEvaluation !== 'COMPLETED'
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['status'],
            message:
              'Live mode audit without completed semantic evaluation cannot be classified as PASS',
          });
        }
      }

      if (report.status === 'REVIEW') {
        if (!report.requiresHumanReview) {
          ctx.addIssue({
            code: 'custom',
            path: ['requiresHumanReview'],
            message: 'Report with status REVIEW must set requiresHumanReview to true',
          });
        }
        if (report.reviewReasons.length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['reviewReasons'],
            message: 'Report with status REVIEW must specify at least one reviewReason',
          });
        }
      }
    });
}

export const auditReportSchema = createAuditReportSchema();

const auditReportSchemaCache = new Map();

export function getCachedAuditReportSchema(options) {
  if (!options || !options.knownPolicyIds) {
    return auditReportSchema;
  }
  const sortedIds = [...new Set(options.knownPolicyIds)].sort();
  const key = sortedIds.join(',');
  let cached = auditReportSchemaCache.get(key);
  if (!cached) {
    cached = createAuditReportSchema({ knownPolicyIds: sortedIds });
    if (auditReportSchemaCache.size < 16) {
      auditReportSchemaCache.set(key, cached);
    }
  }
  return cached;
}

/**
 * Validates an audit report against schema and invariant contracts.
 */
export function validateAuditReport(input, options) {
  const schema = getCachedAuditReportSchema(options);
  return schema.safeParse(input);
}

/**
 * Parses an audit report or throws a descriptive Error.
 */
export function parseAuditReport(input, options) {
  const result = validateAuditReport(input, options);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'auditReport'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid audit report: ${details}`);
  }
  return result.data;
}
