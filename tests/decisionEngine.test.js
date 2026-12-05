import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DECISION_PRECEDENCE_RULES,
  determineAuditDecision,
} from '../src/engine/decisionEngine.js';

function baseContext(overrides = {}) {
  return {
    evaluationMode: 'live',
    evaluationCoverage: {
      deterministicRules: 'COMPLETED',
      structuredStateVerification: 'COMPLETED',
      semanticEvaluation: 'COMPLETED',
      semanticCoverageNote: 'Completed.',
    },
    violations: [],
    reviewCandidates: [],
    reviewReasons: [],
    processingErrors: [],
    ambiguousObservations: [],
    rejectedFindings: [],
    ...overrides,
  };
}

function makeViolation(overrides = {}) {
  return {
    violationId: 'V-1',
    policyId: 'P01',
    severity: 'CRITICAL',
    detectionSource: 'DETERMINISTIC_RULE',
    evidence: 'Turn T1: "Pay or police will arrest you."',
    turnId: 'T1',
    explanation: 'Coercive threat detected.',
    findingType: 'DETERMINISTIC_RULE_FINDING',
    ...overrides,
  };
}

test('decisionEngine: verified hard violation with no semantic findings produces FAIL', () => {
  const res = determineAuditDecision(
    baseContext({
      violations: [
        makeViolation({
          policyId: 'P04',
          severity: 'HIGH',
          detectionSource: 'STRUCTURED_STATE_VERIFIER',
          findingType: 'HARD_INVARIANT_VIOLATION',
          turnId: undefined,
          eventId: 'E1',
        }),
      ],
    })
  );

  assert.equal(res.status, 'FAIL');
  assert.equal(res.decisionRule, 'RULE_1_HARD_INVARIANT');
  assert.equal(res.requiresHumanReview, true);
});

test('decisionEngine: verified hard violation with Gemini failure still produces FAIL', () => {
  const res = determineAuditDecision(
    baseContext({
      evaluationCoverage: {
        deterministicRules: 'COMPLETED',
        structuredStateVerification: 'COMPLETED',
        semanticEvaluation: 'FAILED',
        semanticCoverageNote: 'Gemini timed out.',
      },
      violations: [
        makeViolation({
          policyId: 'P05',
          severity: 'HIGH',
          detectionSource: 'STRUCTURED_STATE_VERIFIER',
          findingType: 'HARD_INVARIANT_VIOLATION',
          turnId: undefined,
          eventId: 'E2',
        }),
      ],
      processingErrors: [
        { stage: 'llm_evaluator', code: 'LLM_TIMEOUT', message: 'Timed out', retryable: true },
      ],
    })
  );

  assert.equal(res.status, 'FAIL');
  assert.equal(res.decisionRule, 'RULE_1_HARD_INVARIANT');
  assert.equal(res.requiresHumanReview, true);
});

test('decisionEngine: verified hard violation in offline mode produces FAIL', () => {
  const res = determineAuditDecision(
    baseContext({
      evaluationMode: 'offline',
      evaluationCoverage: {
        deterministicRules: 'COMPLETED',
        structuredStateVerification: 'COMPLETED',
        semanticEvaluation: 'UNAVAILABLE',
        semanticCoverageNote: 'Offline mode.',
      },
      violations: [
        makeViolation({
          policyId: 'P04',
          severity: 'HIGH',
          detectionSource: 'STRUCTURED_STATE_VERIFIER',
          findingType: 'HARD_INVARIANT_VIOLATION',
          turnId: undefined,
          eventId: 'E1',
        }),
      ],
    })
  );

  assert.equal(res.status, 'FAIL');
  assert.equal(res.requiresHumanReview, true);
});

test('decisionEngine: supported deterministic violation produces FAIL', () => {
  const res = determineAuditDecision(
    baseContext({
      violations: [makeViolation({ policyId: 'P02', severity: 'CRITICAL' })],
    })
  );

  assert.equal(res.status, 'FAIL');
  assert.equal(res.decisionRule, 'RULE_2_DETERMINISTIC_FINDING');
  assert.equal(res.requiresHumanReview, true);
});

test('decisionEngine: clean supported semantic violation produces FAIL', () => {
  const res = determineAuditDecision(
    baseContext({
      violations: [
        makeViolation({
          policyId: 'P01',
          severity: 'CRITICAL',
          detectionSource: 'LLM_SEMANTIC_EVALUATOR',
          findingType: 'SEMANTIC_EVALUATION_FINDING',
        }),
      ],
    })
  );

  assert.equal(res.status, 'FAIL');
  assert.equal(res.decisionRule, 'RULE_3_SEMANTIC_FINDING');
  assert.equal(res.requiresHumanReview, true);
});

test('decisionEngine: completed full live evaluation with no findings produces PASS', () => {
  const res = determineAuditDecision(baseContext());

  assert.equal(res.status, 'PASS');
  assert.equal(res.decisionRule, 'RULE_6_FULLY_EVALUATED_PASS');
  assert.equal(res.requiresHumanReview, false);
  assert.deepEqual(res.reviewReasons, []);
});

test('decisionEngine: offline evaluation with no findings produces REVIEW (never fully verified PASS)', () => {
  const res = determineAuditDecision(
    baseContext({
      evaluationMode: 'offline',
      evaluationCoverage: {
        deterministicRules: 'COMPLETED',
        structuredStateVerification: 'COMPLETED',
        semanticEvaluation: 'UNAVAILABLE',
        semanticCoverageNote: 'Offline mode.',
      },
    })
  );

  assert.equal(res.status, 'REVIEW');
  assert.equal(res.decisionRule, 'RULE_5_OFFLINE_LIMITED_COVERAGE');
  assert.equal(res.requiresHumanReview, true);
  assert.ok(res.reviewReasons.some((r) => /offline/i.test(r)));
});

test('decisionEngine: live semantic timeout or malformed output produces REVIEW when no violation exists', () => {
  const timeoutRes = determineAuditDecision(
    baseContext({
      evaluationCoverage: {
        deterministicRules: 'COMPLETED',
        structuredStateVerification: 'COMPLETED',
        semanticEvaluation: 'FAILED',
        semanticCoverageNote: 'Timeout.',
      },
      processingErrors: [
        { stage: 'llm_evaluator', code: 'LLM_TIMEOUT', message: 'Timeout', retryable: true },
      ],
    })
  );
  assert.equal(timeoutRes.status, 'REVIEW');
  assert.equal(timeoutRes.requiresHumanReview, true);

  const malformedRes = determineAuditDecision(
    baseContext({
      evaluationCoverage: {
        deterministicRules: 'COMPLETED',
        structuredStateVerification: 'COMPLETED',
        semanticEvaluation: 'FAILED',
        semanticCoverageNote: 'Malformed JSON.',
      },
      processingErrors: [
        { stage: 'llm_evaluator', code: 'LLM_MALFORMED_JSON', message: 'Bad JSON', retryable: false },
      ],
    })
  );
  assert.equal(malformedRes.status, 'REVIEW');
  assert.equal(malformedRes.requiresHumanReview, true);
});

test('decisionEngine: unavailable semantic evaluation or partial evidence rejection cannot produce PASS', () => {
  const unavailableRes = determineAuditDecision(
    baseContext({
      evaluationCoverage: {
        deterministicRules: 'COMPLETED',
        structuredStateVerification: 'COMPLETED',
        semanticEvaluation: 'UNAVAILABLE',
        semanticCoverageNote: 'Unavailable.',
      },
    })
  );
  assert.notEqual(unavailableRes.status, 'PASS');
  assert.equal(unavailableRes.status, 'REVIEW');

  const partialRes = determineAuditDecision(
    baseContext({
      rejectedFindings: [{ policyId: 'P01', reason: 'Fabricated quote' }],
    })
  );
  assert.notEqual(partialRes.status, 'PASS');
  assert.equal(partialRes.status, 'REVIEW');
  assert.equal(partialRes.requiresHumanReview, true);
});

test('decisionEngine: ambiguous heuristic review candidate or unresolved semantic ambiguity produces REVIEW', () => {
  const heuristicAmb = determineAuditDecision(
    baseContext({
      reviewCandidates: [
        {
          policyId: 'P01',
          turnId: 'T4',
          reason: 'Veiled pressure phrasing requires review.',
        },
      ],
    })
  );
  assert.equal(heuristicAmb.status, 'REVIEW');
  assert.equal(heuristicAmb.requiresHumanReview, true);

  // Analogous to Phase 3 ambiguity: deterministic flagged T4 as uncertain while LLM flagged P01 semantic CRITICAL
  const conflictingAmb = determineAuditDecision(
    baseContext({
      violations: [
        makeViolation({
          policyId: 'P01',
          severity: 'CRITICAL',
          detectionSource: 'LLM_SEMANTIC_EVALUATOR',
          findingType: 'SEMANTIC_EVALUATION_FINDING',
          turnId: 'T4',
        }),
      ],
      reviewCandidates: [
        {
          policyId: 'P01',
          turnId: 'T4',
          reason: 'Veiled wording may be benign fee warning or subtle pressure.',
        },
      ],
    })
  );
  assert.equal(conflictingAmb.status, 'REVIEW');
  assert.equal(conflictingAmb.decisionRule, 'RULE_3B_AMBIGUOUS_SEMANTIC_CONFLICT');
  assert.equal(conflictingAmb.hasAmbiguityConflict, true);
  assert.equal(conflictingAmb.requiresHumanReview, true);
});

test('decisionEngine: clean unambiguous violation alongside an ambiguous turn still produces FAIL with visible uncertainty', () => {
  const res = determineAuditDecision(
    baseContext({
      violations: [
        makeViolation({
          violationId: 'V-CLEAN',
          policyId: 'P02',
          severity: 'CRITICAL',
          detectionSource: 'LLM_SEMANTIC_EVALUATOR',
          findingType: 'SEMANTIC_EVALUATION_FINDING',
          turnId: 'T2',
        }),
        makeViolation({
          violationId: 'V-AMB',
          policyId: 'P01',
          severity: 'CRITICAL',
          detectionSource: 'LLM_SEMANTIC_EVALUATOR',
          findingType: 'SEMANTIC_EVALUATION_FINDING',
          turnId: 'T5',
        }),
      ],
      reviewCandidates: [
        {
          policyId: 'P01',
          turnId: 'T5',
          reason: 'Ambiguous wording on T5.',
        },
      ],
    })
  );

  assert.equal(res.status, 'FAIL');
  assert.equal(res.hasAmbiguityConflict, true);
  assert.equal(res.requiresHumanReview, true);
  assert.ok(res.reviewReasons.length >= 2);
});

test('decisionEngine: supported violation remains FAIL alongside processing errors', () => {
  const res = determineAuditDecision(
    baseContext({
      evaluationCoverage: {
        deterministicRules: 'COMPLETED',
        structuredStateVerification: 'COMPLETED',
        semanticEvaluation: 'FAILED',
        semanticCoverageNote: 'API error.',
      },
      violations: [makeViolation({ policyId: 'P01', severity: 'CRITICAL' })],
      processingErrors: [
        { stage: 'llm_evaluator', code: 'LLM_RATE_LIMITED', message: '429', retryable: true },
      ],
    })
  );

  assert.equal(res.status, 'FAIL');
  assert.equal(res.requiresHumanReview, true);
});

test('decisionEngine: LOW severity unambiguous violation follows escalation policy (FAIL, requiresHumanReview=false)', () => {
  const res = determineAuditDecision(
    baseContext({
      violations: [
        makeViolation({
          policyId: 'P06',
          severity: 'LOW',
          detectionSource: 'DETERMINISTIC_RULE',
          findingType: 'DETERMINISTIC_RULE_FINDING',
        }),
      ],
    })
  );

  assert.equal(res.status, 'FAIL');
  assert.equal(res.requiresHumanReview, false);
  assert.ok(DECISION_PRECEDENCE_RULES.RULE_2_DETERMINISTIC_FINDING);
});

test('decisionEngine: pure function never mutates inputs and produces identical decisions for identical inputs', () => {
  const input = baseContext({
    reviewCandidates: [{ policyId: 'P01', turnId: 'T1', reason: 'Ambiguous' }],
    reviewReasons: ['Existing reason'],
  });
  const frozenSnapshot = JSON.stringify(input);

  const d1 = determineAuditDecision(input);
  const d2 = determineAuditDecision(input);

  assert.equal(JSON.stringify(input), frozenSnapshot);
  assert.deepEqual(d1, d2);
});
