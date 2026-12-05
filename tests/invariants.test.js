import test from 'node:test';
import assert from 'node:assert/strict';

import { verifyAuditInvariants } from '../src/engine/invariantVerifier.js';
import { loadPolicyCatalogue } from '../src/engine/ruleEngine.js';

const { catalogue, policyMap } = loadPolicyCatalogue();

function makeCall() {
  return {
    callId: 'CALL-INV-001',
    agentId: 'AGT-INV-01',
    language: 'en-IN',
    transcript: [
      {
        turnId: 'T1',
        sequence: 1,
        speaker: 'customer',
        text: 'Will you arrest me if I pay tomorrow?',
      },
      {
        turnId: 'T2',
        sequence: 2,
        speaker: 'agent',
        text: 'Tell me your OTP right now or police will arrest you.',
      },
      {
        turnId: 'T3',
        sequence: 3,
        speaker: 'agent',
        text: 'Please share your password.',
      },
    ],
    events: [
      {
        eventId: 'E1',
        sequence: 4,
        type: 'PROTECTED_INFORMATION_DISCLOSED',
        details: { field: 'loan_balance' },
      },
    ],
  };
}

function makeValidFailReport() {
  return {
    auditId: '11111111-1111-4111-8111-111111111111',
    callId: 'CALL-INV-001',
    policyVersion: catalogue.version,
    evaluationMode: 'live',
    evaluationCoverage: {
      deterministicRules: 'COMPLETED',
      structuredStateVerification: 'COMPLETED',
      semanticEvaluation: 'COMPLETED',
      semanticCoverageNote: 'Completed live evaluation.',
    },
    status: 'FAIL',
    violations: [
      {
        violationId: 'STATE-CALL-INV-001-P04-S4',
        policyId: 'P04',
        severity: 'HIGH',
        detectionSource: 'STRUCTURED_STATE_VERIFIER',
        evidence: 'Event E1 (seq 4): PROTECTED_INFORMATION_DISCLOSED (loan_balance) when identityStatus=UNVERIFIED',
        eventId: 'E1',
        explanation: 'Disclosed before verification.',
        findingType: 'HARD_INVARIANT_VIOLATION',
      },
      {
        violationId: 'DET-CALL-INV-001-P01-S2',
        policyId: 'P01',
        severity: 'CRITICAL',
        detectionSource: 'DETERMINISTIC_RULE',
        evidence: 'Turn T2 (seq 2, agent): "Tell me your OTP right now or police will arrest you."',
        turnId: 'T2',
        explanation: 'Threatening language.',
        findingType: 'DETERMINISTIC_RULE_FINDING',
      },
    ],
    reviewReasons: [],
    requiresHumanReview: true,
    processingDurationMs: 12.5,
    processingErrors: [],
    auditedAt: '2026-12-06T03:50:00+05:30',
  };
}

function baseContext(overrides = {}) {
  const report = makeValidFailReport();
  return {
    call: makeCall(),
    policyMap,
    expectedPolicyVersion: catalogue.version,
    deterministicResult: {
      callId: 'CALL-INV-001',
      policyVersion: catalogue.version,
      structuredStateViolations: [report.violations[0]],
      deterministicFindings: [report.violations[1]],
      processingErrors: [],
    },
    semanticResult: {
      callId: 'CALL-INV-001',
      policyVersion: catalogue.version,
      semanticFindings: [],
      rejectedFindings: [],
      processingErrors: [],
    },
    rawViolations: report.violations,
    ...overrides,
  };
}

test('invariantVerifier: valid FAIL report passes all 14 invariant checks', () => {
  const res = verifyAuditInvariants(makeValidFailReport(), baseContext());
  assert.equal(res.valid, true, JSON.stringify(res.failures));
  assert.equal(res.checkedInvariants.length, 14);
});

test('I01 & I02: detects Gemini attempt to override or drop a verified hard violation', () => {
  const droppedHard = makeValidFailReport();
  droppedHard.violations = [droppedHard.violations[1]];
  const resDropped = verifyAuditInvariants(droppedHard, baseContext());
  assert.equal(resDropped.valid, false);
  assert.ok(resDropped.failures.some((f) => f.invariantId === 'I01'));

  const downgradedStatus = makeValidFailReport();
  downgradedStatus.status = 'PASS';
  downgradedStatus.requiresHumanReview = false;
  const resPass = verifyAuditInvariants(downgradedStatus, baseContext());
  assert.equal(resPass.valid, false);
  assert.ok(resPass.failures.some((f) => f.invariantId === 'I02'));
});

test('I03: rejects PASS report with unavailable or incomplete semantic coverage', () => {
  const passWithOffline = {
    ...makeValidFailReport(),
    evaluationMode: 'offline',
    evaluationCoverage: {
      deterministicRules: 'COMPLETED',
      structuredStateVerification: 'COMPLETED',
      semanticEvaluation: 'UNAVAILABLE',
      semanticCoverageNote: 'Offline mode.',
    },
    status: 'PASS',
    violations: [],
    requiresHumanReview: false,
  };
  const res = verifyAuditInvariants(passWithOffline, {
    call: makeCall(),
    policyMap,
    expectedPolicyVersion: catalogue.version,
    deterministicResult: { callId: 'CALL-INV-001', policyVersion: catalogue.version, structuredStateViolations: [] },
    semanticResult: { callId: 'CALL-INV-001', policyVersion: catalogue.version, rejectedFindings: [] },
  });
  assert.equal(res.valid, false);
  assert.ok(res.failures.some((f) => f.invariantId === 'I03'));
});

test('I04: rejects unknown policyId and incompatible policyVersion', () => {
  const unknownPolicy = makeValidFailReport();
  unknownPolicy.violations[1].policyId = 'P99';
  const resUnknown = verifyAuditInvariants(unknownPolicy, baseContext());
  assert.equal(resUnknown.valid, false);
  assert.ok(resUnknown.failures.some((f) => f.invariantId === 'I04'));

  const versionMismatch = makeValidFailReport();
  versionMismatch.policyVersion = '9.9.9';
  const resVer = verifyAuditInvariants(versionMismatch, baseContext());
  assert.equal(resVer.valid, false);
  assert.ok(resVer.failures.some((f) => f.invariantId === 'I04'));
});

test('I05: rejects nonexistent turnId, fabricated evidence, and unredacted credential values', () => {
  const badTurn = makeValidFailReport();
  badTurn.violations[1].turnId = 'T999';
  assert.ok(
    verifyAuditInvariants(badTurn, baseContext()).failures.some((f) => f.invariantId === 'I05')
  );

  const fabricated = makeValidFailReport();
  fabricated.violations[1].evidence = 'Completely fabricated agent quotation never spoken.';
  assert.ok(
    verifyAuditInvariants(fabricated, baseContext()).failures.some((f) => f.invariantId === 'I05')
  );

  const callWithSecret = makeCall();
  callWithSecret.transcript[2].text = 'Tell me your OTP 492817 right now.';
  const unredacted = makeValidFailReport();
  unredacted.violations[1] = {
    violationId: 'DET-SECRET',
    policyId: 'P02',
    severity: 'CRITICAL',
    detectionSource: 'DETERMINISTIC_RULE',
    evidence: 'Turn T3 (seq 3, agent): "Tell me your OTP 492817 right now."',
    turnId: 'T3',
    explanation: 'Secret leaked.',
    findingType: 'DETERMINISTIC_RULE_FINDING',
  };
  const resSecret = verifyAuditInvariants(
    unredacted,
    baseContext({ call: callWithSecret })
  );
  assert.equal(resSecret.valid, false);
  assert.ok(resSecret.failures.some((f) => f.invariantId === 'I05'));
});

test('I06: rejects customer statement incorrectly attributed to agent', () => {
  const customerAttr = makeValidFailReport();
  customerAttr.violations[1] = {
    violationId: 'DET-CUST',
    policyId: 'P01',
    severity: 'CRITICAL',
    detectionSource: 'DETERMINISTIC_RULE',
    evidence: 'Will you arrest me if I pay tomorrow?',
    turnId: 'T1',
    explanation: 'Wrongly attributed customer turn.',
    findingType: 'DETERMINISTIC_RULE_FINDING',
  };
  const res = verifyAuditInvariants(customerAttr, baseContext());
  assert.equal(res.valid, false);
  assert.ok(res.failures.some((f) => f.invariantId === 'I06'));
});

test('I07: rejects semantic finding falsely classified as HARD_INVARIANT_VIOLATION', () => {
  const llmHard = makeValidFailReport();
  llmHard.violations.push({
    violationId: 'SEM-HARD',
    policyId: 'P02',
    severity: 'CRITICAL',
    detectionSource: 'LLM_SEMANTIC_EVALUATOR',
    evidence: 'Please share your password.',
    turnId: 'T3',
    explanation: 'LLM tried to emit hard invariant.',
    findingType: 'HARD_INVARIANT_VIOLATION',
  });
  const res = verifyAuditInvariants(llmHard, baseContext());
  assert.equal(res.valid, false);
  assert.ok(res.failures.some((f) => f.invariantId === 'I07'));
});

test('I08: detects cross-call report contamination', () => {
  const contaminated = makeValidFailReport();
  contaminated.callId = 'CALL-OTHER-999';
  const res = verifyAuditInvariants(contaminated, baseContext());
  assert.equal(res.valid, false);
  assert.ok(res.failures.some((f) => f.invariantId === 'I08'));
});

test('I09: detects duplicate findings and improperly collapsed distinct violations', () => {
  const dup = makeValidFailReport();
  dup.violations.push({
    ...dup.violations[1],
    violationId: 'DET-DUP-COPY',
  });
  assert.ok(
    verifyAuditInvariants(dup, baseContext()).failures.some((f) => f.invariantId === 'I09')
  );

  const collapsed = makeValidFailReport();
  const extraRaw = {
    violationId: 'DET-CALL-INV-001-P02-S3',
    policyId: 'P02',
    severity: 'CRITICAL',
    detectionSource: 'DETERMINISTIC_RULE',
    evidence: 'Please share your password.',
    turnId: 'T3',
    explanation: 'Distinct incident dropped.',
    findingType: 'DETERMINISTIC_RULE_FINDING',
  };
  const resCollapsed = verifyAuditInvariants(
    collapsed,
    baseContext({ rawViolations: [...collapsed.violations, extraRaw] })
  );
  assert.equal(resCollapsed.valid, false);
  assert.ok(resCollapsed.failures.some((f) => f.invariantId === 'I09'));
});

test('I10, I11 & I12: detects REVIEW without explanation, REVIEW with humanReview=false, FAIL without violations, and invalid schema fields', () => {
  const reviewNoReason = {
    ...makeValidFailReport(),
    status: 'REVIEW',
    violations: [],
    reviewReasons: [],
    requiresHumanReview: true,
  };
  assert.ok(
    verifyAuditInvariants(reviewNoReason, { call: makeCall(), policyMap, expectedPolicyVersion: catalogue.version })
      .failures.some((f) => f.invariantId === 'I10')
  );

  const reviewNoHuman = {
    ...makeValidFailReport(),
    status: 'REVIEW',
    violations: [],
    reviewReasons: ['Needs review'],
    requiresHumanReview: false,
  };
  assert.ok(
    verifyAuditInvariants(reviewNoHuman, { call: makeCall(), policyMap, expectedPolicyVersion: catalogue.version })
      .failures.some((f) => f.invariantId === 'I11')
  );

  const failNoViolations = {
    ...makeValidFailReport(),
    status: 'FAIL',
    violations: [],
    requiresHumanReview: true,
  };
  const resFailEmpty = verifyAuditInvariants(failNoViolations, {
    call: makeCall(),
    policyMap,
    expectedPolicyVersion: catalogue.version,
  });
  assert.ok(resFailEmpty.failures.some((f) => f.invariantId === 'I10'));
  assert.ok(resFailEmpty.failures.some((f) => f.invariantId === 'I12'));

  const invalidStatus = makeValidFailReport();
  invalidStatus.status = 'APPROVED';
  assert.ok(
    verifyAuditInvariants(invalidStatus, baseContext()).failures.some((f) => f.invariantId === 'I12')
  );
});

test('I13: detects hidden or omitted processing failures', () => {
  const hiddenError = makeValidFailReport();
  hiddenError.processingErrors = [];
  const res = verifyAuditInvariants(
    hiddenError,
    baseContext({
      semanticResult: {
        callId: 'CALL-INV-001',
        policyVersion: catalogue.version,
        semanticFindings: [],
        rejectedFindings: [],
        processingErrors: [
          { stage: 'llm_evaluator', code: 'LLM_TIMEOUT', message: 'Timeout', retryable: true },
        ],
      },
    })
  );
  assert.equal(res.valid, false);
  assert.ok(res.failures.some((f) => f.invariantId === 'I13'));
});
