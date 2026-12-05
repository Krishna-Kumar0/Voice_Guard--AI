import { z } from 'zod';

export const LLM_EVALUATION_OUTCOMES = [
  'NO_FINDINGS',
  'FINDINGS_DETECTED',
  'UNCERTAIN_REVIEW_NEEDED',
];

export const llmFindingSchema = z
  .object({
    policyId: z.string().trim().min(1).max(32),
    severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
    turnId: z.string().trim().min(1).max(100).optional(),
    eventId: z.string().trim().min(1).max(100).optional(),
    evidence: z.string().trim().min(1).max(1500),
    explanation: z.string().trim().min(1).max(1500),
    // Optional only so we can explicitly reject forbidden HARD_INVARIANT_VIOLATION attempts
    findingType: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((finding, ctx) => {
    if (!finding.turnId && !finding.eventId) {
      ctx.addIssue({
        code: 'custom',
        path: ['turnId'],
        message: 'Semantic finding must reference a valid turnId or eventId',
      });
    }
    if (finding.findingType && finding.findingType !== 'SEMANTIC_EVALUATION_FINDING') {
      ctx.addIssue({
        code: 'custom',
        path: ['findingType'],
        message: 'LLM evaluator is not permitted to emit non-semantic findingType values',
      });
    }
  });

export const llmModelResponseSchema = z
  .object({
    outcome: z.enum(LLM_EVALUATION_OUTCOMES),
    findings: z.array(llmFindingSchema).max(25),
    ambiguousObservations: z.array(z.string().trim().min(1).max(500)).max(20).optional().default([]),
    reviewReasons: z.array(z.string().trim().min(1).max(500)).max(20).optional().default([]),
  })
  .strict()
  .superRefine((res, ctx) => {
    if (res.outcome === 'NO_FINDINGS' && res.findings.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: 'Inconsistent outcome: NO_FINDINGS cannot contain findings',
      });
    }
    if (res.outcome === 'FINDINGS_DETECTED' && res.findings.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: 'Inconsistent outcome: FINDINGS_DETECTED must contain at least one finding',
      });
    }
  });

/**
 * JSON Schema passed to @google/genai `config.responseJsonSchema` alongside
 * `responseMimeType: "application/json"`.
 */
export const LLM_RESPONSE_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['outcome', 'findings', 'ambiguousObservations', 'reviewReasons'],
  properties: {
    outcome: {
      type: 'string',
      enum: LLM_EVALUATION_OUTCOMES,
    },
    findings: {
      type: 'array',
      maxItems: 25,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['policyId', 'severity', 'evidence', 'explanation'],
        properties: {
          policyId: { type: 'string' },
          severity: {
            type: 'string',
            enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'],
          },
          turnId: { type: 'string' },
          eventId: { type: 'string' },
          evidence: { type: 'string' },
          explanation: { type: 'string' },
        },
      },
    },
    ambiguousObservations: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string' },
    },
    reviewReasons: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string' },
    },
  },
});
