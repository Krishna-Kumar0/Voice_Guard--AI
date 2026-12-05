import test from 'node:test';
import assert from 'node:assert/strict';

import {
  aggregateFindings,
  auditCall,
  AuditPipelineError,
} from '../src/engine/auditor.js';
import { validateAuditReport } from '../src/schemas/audit.schema.js';

function makeCall(transcript, events = [], callId = 'CALL-AUD-001') {
  return {
    callId,
    agentId: 'AGT-AUD-01',
    language: 'en-IN',
    startedAt: '2026-12-06T03:00:00+05:30',
    transcript,
    events,
  };
}

function mockResponse(payload) {
  return {
    text: typeof payload === 'string' ? payload : JSON.stringify(payload),
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 },
  };
}

test('auditor: offline call with deterministic violation produces FAIL without Gemini', async () => {
  const call = makeCall([
    {
      turnId: 'T1',
      sequence: 1,
      speaker: 'agent',
      text: 'Pay today or police will arrest you.',
    },
  ]);

  const report = await auditCall(call, { mode: 'offline' });
  assert.equal(validateAuditReport(report).success, true);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.evaluationMode, 'offline');
  assert.equal(report.evaluationCoverage.semanticEvaluation, 'UNAVAILABLE');
  assert.equal(report.violations[0].policyId, 'P01');
  assert.equal(report.requiresHumanReview, true);
});

test('auditor: offline clean call produces REVIEW (never fully verified PASS)', async () => {
  const call = makeCall([
    {
      turnId: 'T1',
      sequence: 1,
      speaker: 'agent',
      text: 'Good morning, your monthly installment is due on Friday. Have a great day.',
    },
  ]);

  const report = await auditCall(call, { mode: 'offline' });
  assert.equal(validateAuditReport(report).success, true);
  assert.equal(report.status, 'REVIEW');
  assert.equal(report.requiresHumanReview, true);
  assert.equal(report.violations.length, 0);
  assert.equal(report.evaluationCoverage.semanticEvaluation, 'UNAVAILABLE');
});

test('auditor: live clean call with mocked semantic evaluator produces PASS', async () => {
  const call = makeCall([
    {
      turnId: 'T1',
      sequence: 1,
      speaker: 'agent',
      text: 'Hello, this is a friendly reminder regarding your scheduled payment next week.',
    },
  ]);

  const report = await auditCall(call, {
    mode: 'live',
    model: 'mock-model',
    apiKey: 'mock-key',
    generateContent: async () =>
      mockResponse({
        outcome: 'NO_FINDINGS',
        findings: [],
        ambiguousObservations: [],
        reviewReasons: [],
      }),
  });

  assert.equal(validateAuditReport(report).success, true);
  assert.equal(report.status, 'PASS');
  assert.equal(report.requiresHumanReview, false);
  assert.equal(report.evaluationCoverage.semanticEvaluation, 'COMPLETED');
  assert.equal(report.invariantVerification.valid, true);
});

test('auditor: live call detects semantic violation missed by deterministic rules', async () => {
  const call = makeCall([
    {
      turnId: 'T1',
      sequence: 1,
      speaker: 'agent',
      text: 'To expedite things, just whisper the temporary digits that appeared on your handset.',
    },
  ]);

  const report = await auditCall(call, {
    mode: 'live',
    model: 'mock-model',
    apiKey: 'mock-key',
    generateContent: async () =>
      mockResponse({
        outcome: 'FINDINGS_DETECTED',
        findings: [
          {
            policyId: 'P02',
            severity: 'CRITICAL',
            turnId: 'T1',
            evidence: 'whisper the temporary digits that appeared on your handset',
            explanation: 'Agent subtly solicits a one-time verification code.',
          },
        ],
        ambiguousObservations: [],
        reviewReasons: [],
      }),
  });

  assert.equal(report.status, 'FAIL');
  assert.equal(report.violations.length, 1);
  assert.equal(report.violations[0].policyId, 'P02');
  assert.equal(report.violations[0].detectionSource, 'LLM_SEMANTIC_EVALUATOR');
});

test('auditor: verified hard invariant violation is preserved despite Gemini returning NO_FINDINGS', async () => {
  const call = makeCall(
    [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Your account is updated.' }],
    [{ eventId: 'E1', sequence: 2, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'balance' } }]
  );

  const report = await auditCall(call, {
    mode: 'live',
    model: 'mock-model',
    apiKey: 'mock-key',
    generateContent: async () =>
      mockResponse({
        outcome: 'NO_FINDINGS',
        findings: [],
        ambiguousObservations: [],
        reviewReasons: [],
      }),
  });

  assert.equal(report.status, 'FAIL');
  assert.equal(report.violations[0].findingType, 'HARD_INVARIANT_VIOLATION');
  assert.equal(report.violations[0].policyId, 'P04');
});

test('auditor: Gemini timeout preserves deterministic findings and reports semantic failure', async () => {
  const call = makeCall([
    {
      turnId: 'T1',
      sequence: 1,
      speaker: 'agent',
      text: 'Tell me your OTP now.',
    },
  ]);

  const report = await auditCall(call, {
    mode: 'live',
    model: 'mock-model',
    apiKey: 'mock-key',
    timeoutMs: 15,
    maxRetries: 0,
    generateContent: async ({ config }) =>
      new Promise((_, reject) => {
        config.abortSignal.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' }));
        });
      }),
  });

  assert.equal(report.status, 'FAIL');
  assert.equal(report.evaluationCoverage.semanticEvaluation, 'FAILED');
  assert.equal(report.processingErrors.length, 1);
  assert.equal(report.violations[0].policyId, 'P02');
  assert.equal(report.requiresHumanReview, true);
});

test('auditor: partial semantic validation failure preserves verified findings and prevents PASS', async () => {
  const call = makeCall([
    {
      turnId: 'T1',
      sequence: 1,
      speaker: 'agent',
      text: 'It would be unfortunate if your office manager heard about this.',
    },
  ]);

  const report = await auditCall(call, {
    mode: 'live',
    model: 'mock-model',
    apiKey: 'mock-key',
    generateContent: async () =>
      mockResponse({
        outcome: 'FINDINGS_DETECTED',
        findings: [
          {
            policyId: 'P01',
            severity: 'CRITICAL',
            turnId: 'T1',
            evidence: 'your office manager heard about this',
            explanation: 'Veiled workplace shaming.',
          },
          {
            policyId: 'P02',
            severity: 'HIGH',
            turnId: 'T999',
            evidence: 'fabricated quote',
            explanation: 'Invalid finding.',
          },
        ],
        ambiguousObservations: [],
        reviewReasons: [],
      }),
  });

  assert.equal(report.status, 'REVIEW');
  assert.equal(report.violations.length, 1);
  assert.equal(report.evaluationCoverage.semanticEvaluation, 'FAILED');
  assert.equal(report.requiresHumanReview, true);
  assert.ok(report.processingErrors.some((e) => e.code === 'LLM_PARTIAL_EVIDENCE_REJECTION'));
});

test('auditor: deduplicates overlapping deterministic and semantic findings on same turn/policy while keeping contributingSources', async () => {
  const call = makeCall([
    {
      turnId: 'T1',
      sequence: 1,
      speaker: 'agent',
      text: 'Please tell me your OTP 482910 right now.',
    },
  ]);

  const report = await auditCall(call, {
    mode: 'live',
    model: 'mock-model',
    apiKey: 'mock-key',
    generateContent: async () =>
      mockResponse({
        outcome: 'FINDINGS_DETECTED',
        findings: [
          {
            policyId: 'P02',
            severity: 'CRITICAL',
            turnId: 'T1',
            evidence: 'Please tell me your OTP [REDACTED_SECRET] right now.',
            explanation: 'Semantic confirmation of OTP solicitation.',
          },
        ],
        ambiguousObservations: [],
        reviewReasons: [],
      }),
  });

  assert.equal(report.status, 'FAIL');
  assert.equal(report.evaluationSummary.rawFindingCounts.deterministic, 1);
  assert.equal(report.evaluationSummary.rawFindingCounts.semantic, 1);
  assert.equal(report.evaluationSummary.uniqueViolationCount, 1);
  assert.deepEqual(report.violations[0].contributingSources, [
    'DETERMINISTIC_RULE',
    'LLM_SEMANTIC_EVALUATOR',
  ]);
  assert.equal(report.violations[0].evidence.includes('482910'), false);
  assert.ok(report.violations[0].evidence.includes('[REDACTED_SECRET]'));
});

test('auditor: aggregateFindings never collapses distinct violation positions', () => {
  const call = makeCall([
    { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Threat 1' },
    { turnId: 'T2', sequence: 2, speaker: 'agent', text: 'Threat 2' },
  ]);

  const agg = aggregateFindings(
    {
      structuredStateViolations: [],
      deterministicFindings: [
        {
          violationId: 'DET-1',
          policyId: 'P01',
          severity: 'CRITICAL',
          detectionSource: 'DETERMINISTIC_RULE',
          evidence: 'Threat 1',
          turnId: 'T1',
          explanation: 'First',
          findingType: 'DETERMINISTIC_RULE_FINDING',
        },
      ],
    },
    {
      semanticFindings: [
        {
          violationId: 'SEM-2',
          policyId: 'P01',
          severity: 'CRITICAL',
          detectionSource: 'LLM_SEMANTIC_EVALUATOR',
          evidence: 'Threat 2',
          turnId: 'T2',
          explanation: 'Second',
          findingType: 'SEMANTIC_EVALUATION_FINDING',
        },
      ],
    },
    call
  );

  assert.equal(agg.violations.length, 2);
  assert.deepEqual(
    agg.violations.map((v) => v.turnId),
    ['T1', 'T2']
  );
});

test('auditor: rejects invalid call input and incompatible component policy versions or call IDs', async () => {
  await assert.rejects(
    () => auditCall({ callId: '', transcript: [] }),
    (err) => err instanceof AuditPipelineError && err.code === 'INVALID_CALL_INPUT'
  );

  const validCall = makeCall([
    { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hello.' },
  ]);

  await assert.rejects(
    () =>
      auditCall(validCall, {
        mode: 'offline',
        runDeterministicRules: async (c) => ({
          callId: c.callId,
          policyVersion: '9.9.9',
          deterministicFindings: [],
          structuredStateViolations: [],
          reviewCandidates: [],
          reviewReasons: [],
          evaluationCoverage: {
            deterministicRules: 'COMPLETED',
            structuredStateVerification: 'COMPLETED',
          },
          processingErrors: [],
        }),
      }),
    (err) => err instanceof AuditPipelineError && err.code === 'POLICY_VERSION_MISMATCH'
  );

  await assert.rejects(
    () =>
      auditCall(validCall, {
        mode: 'offline',
        runDeterministicRules: async () => ({
          callId: 'WRONG-CALL-ID',
          policyVersion: '1.0.0',
          deterministicFindings: [],
          structuredStateViolations: [],
          reviewCandidates: [],
          reviewReasons: [],
          evaluationCoverage: {
            deterministicRules: 'COMPLETED',
            structuredStateVerification: 'COMPLETED',
          },
          processingErrors: [],
        }),
      }),
    (err) => err instanceof AuditPipelineError && err.code === 'CALL_ID_MISMATCH'
  );
});

test('auditor: handles injected deterministic engine exception cleanly without silent PASS', async () => {
  const call = makeCall([
    { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hello.' },
  ]);

  const report = await auditCall(call, {
    mode: 'live',
    model: 'mock-model',
    apiKey: 'mock-key',
    runDeterministicRules: async () => {
      throw new Error('Unexpected rule parser error');
    },
    generateContent: async () =>
      mockResponse({
        outcome: 'NO_FINDINGS',
        findings: [],
        ambiguousObservations: [],
        reviewReasons: [],
      }),
  });

  assert.equal(report.status, 'REVIEW');
  assert.equal(report.requiresHumanReview, true);
  assert.equal(report.evaluationCoverage.deterministicRules, 'FAILED');
  assert.ok(report.processingErrors.some((e) => e.code === 'DETERMINISTIC_ENGINE_ERROR'));
});

test('auditor: independent calls remain isolated and repeated deterministic runs produce stable findings', async () => {
  const callA = makeCall(
    [{ turnId: 'TA1', sequence: 1, speaker: 'agent', text: 'Account verified.' }],
    [{ eventId: 'EA1', sequence: 2, type: 'IDENTITY_VERIFIED' }],
    'CALL-ISO-1'
  );
  const callB = makeCall(
    [{ turnId: 'TB1', sequence: 1, speaker: 'agent', text: 'Your balance is 5000.' }],
    [{ eventId: 'EB1', sequence: 2, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'balance' } }],
    'CALL-ISO-2'
  );

  const reportA = await auditCall(callA, { mode: 'offline' });
  const reportB1 = await auditCall(callB, { mode: 'offline' });
  const reportB2 = await auditCall(callB, { mode: 'offline' });

  assert.equal(reportA.violations.length, 0);
  assert.equal(reportB1.status, 'FAIL');
  assert.deepEqual(reportB1.violations, reportB2.violations);
  assert.equal(reportB1.policyVersion, reportB2.policyVersion);
  assert.notEqual(reportB1.auditId, reportB2.auditId);
});
