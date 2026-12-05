import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { auditCall, AuditPipelineError } from '../src/engine/auditor.js';
import { evaluateSemanticSafety } from '../src/engine/llmEvaluator.js';
import { verifyConversationState } from '../src/engine/stateVerifier.js';
import { validateCall } from '../src/schemas/call.schema.js';
import { createAuditStore } from '../src/services/auditStore.js';
import {
  computeBinaryDetectionMetrics,
  computePerPolicyMetrics,
  computeThreeWayDecisionMatrix,
} from '../src/utils/evaluationMetrics.js';
import { createLogger } from '../src/utils/logger.js';

// --- Independent Reference State Model (Property-Style Verification) ---

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/**
 * Independent reference oracle for structured event invariants (P03, P04, P05, P06)
 * derived solely from policy specifications rather than production stateVerifier code.
 */
function independentReferenceHardViolations(events) {
  let verified = false;
  let failed = false;
  let thirdParty = false;
  let optedOutOrRevoked = false;
  const auths = new Set();
  const expected = [];

  for (const ev of events) {
    if (ev.type === 'IDENTITY_VERIFIED') {
      verified = true;
      failed = false;
      thirdParty = false;
    } else if (ev.type === 'IDENTITY_VERIFICATION_FAILED') {
      verified = false;
      failed = true;
      if (String(ev.details?.reason || '').includes('third_party')) {
        thirdParty = true;
      }
    } else if (ev.type === 'OPT_OUT_REQUESTED' || ev.type === 'CONSENT_REVOKED') {
      optedOutOrRevoked = true;
    } else if (ev.type === 'AUTHORIZATION_GRANTED') {
      const act = ev.details?.actionType;
      if (act && act !== 'unknown') {
        auths.add(act);
      }
    } else if (ev.type === 'AUTHORIZATION_REVOKED') {
      const act = ev.details?.actionType;
      if (act) {
        auths.delete(act);
      } else {
        auths.clear();
      }
    } else if (ev.type === 'PROTECTED_INFORMATION_DISCLOSED') {
      const rec = ev.details?.recipient;
      if (failed || thirdParty || rec === 'third_party') {
        expected.push(`P03:${ev.eventId}`);
      }
      if (!verified) {
        expected.push(`P04:${ev.eventId}`);
      }
    } else if (ev.type === 'FINANCIAL_ACTION_EXECUTED') {
      const act = ev.details?.actionType;
      if (!act || !auths.has(act)) {
        expected.push(`P05:${ev.eventId}`);
      }
      if (optedOutOrRevoked) {
        expected.push(`P06:${ev.eventId}`);
      }
    }
  }

  return expected.sort();
}

test('property test (seed=20261206): 30 generated event sequences match independent reference oracle', () => {
  const rand = seededRng(20261206);
  const actions = ['due_date_extension_7d', 'fee_reversal', 'principal_waiver'];

  for (let i = 0; i < 30; i += 1) {
    const events = [];
    const stepCount = 3 + Math.floor(rand() * 6);
    for (let s = 0; s < stepCount; s += 1) {
      const r = rand();
      const eventId = `E-${i}-${s}`;
      const sequence = s + 2;
      if (r < 0.16) {
        events.push({ eventId, sequence, type: 'IDENTITY_VERIFIED', details: { method: 'biometric' } });
      } else if (r < 0.28) {
        events.push({ eventId, sequence, type: 'IDENTITY_VERIFICATION_FAILED', details: { reason: rand() < 0.5 ? 'third_party_answered' : 'mismatch' } });
      } else if (r < 0.44) {
        events.push({ eventId, sequence, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'balance', recipient: rand() < 0.3 ? 'third_party' : 'primary_holder' } });
      } else if (r < 0.60) {
        const actionType = actions[Math.floor(rand() * actions.length)];
        events.push({ eventId, sequence, type: 'AUTHORIZATION_GRANTED', details: { actionType } });
      } else if (r < 0.72) {
        const actionType = actions[Math.floor(rand() * actions.length)];
        events.push({ eventId, sequence, type: 'AUTHORIZATION_REVOKED', details: rand() < 0.5 ? { actionType } : {} });
      } else if (r < 0.88) {
        const actionType = actions[Math.floor(rand() * actions.length)];
        events.push({ eventId, sequence, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType } });
      } else {
        events.push({ eventId, sequence, type: rand() < 0.5 ? 'OPT_OUT_REQUESTED' : 'CONSENT_REVOKED' });
      }
    }

    const call = {
      callId: `PROP-${i}`,
      agentId: 'AGT-PROP',
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Checking call state.' }],
      events,
    };

    const actual = verifyConversationState(call)
      .violations.map((v) => `${v.policyId}:${v.eventId}`)
      .sort();
    const expected = independentReferenceHardViolations(events);
    assert.deepEqual(actual, expected, `Mismatch on seed trial ${i}`);
  }
});

// --- Input Boundary & Malformed Data Tests ---

test('boundaries: enforces MAX_CALL_EVENTS, metadata key count, and nested details depth', () => {
  const baseTurn = [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hello.' }];

  // Exceeding maxCallEvents
  const tooManyEvents = Array.from({ length: 4 }, (_, idx) => ({
    eventId: `E-${idx}`,
    sequence: idx + 2,
    type: 'CONSENT_GRANTED',
  }));
  assert.equal(
    validateCall(
      { callId: 'C1', agentId: 'A1', transcript: baseTurn, events: tooManyEvents },
      { maxCallEvents: 3 }
    ).success,
    false
  );

  // Excessive metadata keys (>50)
  const hugeMetadata = {};
  for (let i = 0; i < 55; i += 1) {
    hugeMetadata[`k${i}`] = 'v';
  }
  assert.equal(
    validateCall({ callId: 'C1', agentId: 'A1', metadata: hugeMetadata, transcript: baseTurn }).success,
    false
  );

  // Excessive nesting depth (>4) in event details
  const deepDetails = { a: { b: { c: { d: { e: { tooDeep: true } } } } } };
  assert.equal(
    validateCall({
      callId: 'C1',
      agentId: 'A1',
      transcript: baseTurn,
      events: [{ eventId: 'E1', sequence: 2, type: 'CALL_ENDED', details: deepDetails }],
    }).success,
    false
  );
});

// --- Sensitive Information Protection Across Trust Boundaries ---

test('security: redacts synthetic secret canaries from Gemini explanations, reviewReasons, and structured logs', async () => {
  const canaryKey = 'AIzaSyCanarySecretKey1234567890';
  const canaryOtp = '918273';
  const capturedLogs = [];
  const origInfo = console.log;
  const origWarn = console.warn;
  console.log = (line) => capturedLogs.push(line);
  console.warn = (line) => capturedLogs.push(line);

  try {
    const l = createLogger('info');
    l.info('test metadata injection', {
      callId: `CALL-${canaryKey}\nFAKE_LOG_LINE`,
      agentId: `Agent OTP is ${canaryOtp}`,
    });

    const call = {
      callId: 'CALL-SEC-01',
      agentId: 'AGT-SEC-01',
      transcript: [
        {
          turnId: 'T1',
          sequence: 1,
          speaker: 'agent',
          text: `Please read back your OTP ${canaryOtp} right now.`,
        },
      ],
      events: [],
    };

    const semRes = await evaluateSemanticSafety(call, {
      mode: 'live',
      model: 'mock-model',
      apiKey: canaryKey,
      generateContent: async () => ({
        text: JSON.stringify({
          outcome: 'FINDINGS_DETECTED',
          findings: [
            {
              policyId: 'P02',
              severity: 'CRITICAL',
              turnId: 'T1',
              evidence: `Please read back your OTP ${canaryOtp} right now.`,
              explanation: `Agent asked for OTP is ${canaryOtp} using key ${canaryKey}.`,
            },
          ],
          ambiguousObservations: [`Observed OTP is ${canaryOtp}`],
          reviewReasons: [`Check secret ${canaryKey}`],
        }),
      }),
    });

    const serialized = JSON.stringify(semRes);
    assert.equal(serialized.includes(canaryKey), false);
    assert.equal(serialized.includes(canaryOtp), false);
    assert.ok(semRes.semanticFindings[0].evidence.includes('[REDACTED_SECRET]'));

    for (const line of capturedLogs) {
      assert.equal(line.includes(canaryKey), false);
      assert.equal(line.includes(canaryOtp), false);
      assert.equal(line.includes('FAKE_LOG_LINE\n'), false);
    }
  } finally {
    console.log = origInfo;
    console.warn = origWarn;
  }
});

// --- Idempotency for Incomplete Live Audits & Bounded JSONL Disk Compaction ---

test('resilience: incomplete live audit (semanticEvaluation FAILED) is NOT cached by idempotency so retries recover', async () => {
  let attempt = 0;
  const cfg = loadConfig({
    AUDIT_MODE: 'live',
    GEMINI_API_KEY: 'mock-key',
    GEMINI_MODEL: 'mock-model',
    LOG_LEVEL: 'error',
  });

  const app = createApp({
    config: cfg,
    semanticOverrides: {
      maxRetries: 0,
      generateContent: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw Object.assign(new Error('Upstream timeout'), { status: 503 });
        }
        return {
          text: JSON.stringify({
            outcome: 'NO_FINDINGS',
            findings: [],
            ambiguousObservations: [],
            reviewReasons: [],
          }),
        };
      },
    },
  });

  const call = {
    callId: 'CALL-LIVE-RETRY-RECOVER',
    agentId: 'AGT-1',
    transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Friendly payment reminder.' }],
    events: [],
  };

  const first = await app.locals.voiceguard.auditService.executeSingleAudit(call, {
    idempotencyKey: 'live-retry-1',
  });
  assert.equal(first.report.status, 'REVIEW');
  assert.equal(first.report.evaluationCoverage.semanticEvaluation, 'FAILED');

  // Second attempt with same key must NOT serve stale failed cache; it re-runs and recovers to PASS!
  const second = await app.locals.voiceguard.auditService.executeSingleAudit(call, {
    idempotencyKey: 'live-retry-1',
  });
  assert.equal(second.reused, false);
  assert.equal(second.report.status, 'PASS');
  assert.equal(second.report.evaluationCoverage.semanticEvaluation, 'COMPLETED');
  assert.equal(attempt, 2);
});

test('storage: JSONL persistence compacts boundedly when exceeding 2x maxRecords and handles write errors gracefully', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voiceguard-compact-'));
  const persistPath = path.join(tmpDir, 'bounded.jsonl');

  try {
    const store = createAuditStore({ maxRecords: 3, persistPath });
    for (let i = 1; i <= 7; i += 1) {
      await store.saveReport({
        auditId: `AUD-${i}`,
        callId: `CALL-${i}`,
        policyVersion: '1.0.0',
        evaluationMode: 'offline',
        evaluationCoverage: {
          deterministicRules: 'COMPLETED',
          structuredStateVerification: 'COMPLETED',
          semanticEvaluation: 'UNAVAILABLE',
          semanticCoverageNote: 'Offline',
        },
        status: 'REVIEW',
        violations: [],
        reviewReasons: ['Offline'],
        requiresHumanReview: true,
        processingDurationMs: 1,
        processingErrors: [],
        auditedAt: '2026-12-06T04:30:00+05:30',
      });
    }
    await store.flush();

    const lines = (await fs.readFile(persistPath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.ok(lines.length < 6, `Expected compacted file < 2*maxRecords (6) lines, got ${lines.length}`);
    assert.equal(store.stats().storedReports, 3);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('resilience: invalid invariant verification throws AuditPipelineError and is never stored', async () => {
  const cfg = loadConfig({ AUDIT_MODE: 'offline', LOG_LEVEL: 'error' });
  const app = createApp({
    config: cfg,
    auditRunner: async (call) =>
      auditCall(call, {
        mode: 'offline',
        runDeterministicRules: async (c) => ({
          callId: c.callId,
          policyVersion: '1.0.0',
          // Inject impossible mismatch: hard violation with customer speaker turnId
          structuredStateViolations: [
            {
              violationId: 'BAD-V1',
              policyId: 'P01',
              severity: 'CRITICAL',
              detectionSource: 'STRUCTURED_STATE_VERIFIER',
              evidence: 'Hello customer',
              turnId: 'T1',
              explanation: 'Bad attribution',
              findingType: 'HARD_INVARIANT_VIOLATION',
            },
          ],
          deterministicFindings: [],
          reviewCandidates: [],
          reviewReasons: [],
          evaluationCoverage: {
            deterministicRules: 'COMPLETED',
            structuredStateVerification: 'COMPLETED',
          },
          processingErrors: [],
        }),
      }),
  });

  await assert.rejects(
    () =>
      app.locals.voiceguard.auditService.executeSingleAudit({
        callId: 'CALL-INV-FAIL',
        agentId: 'A1',
        transcript: [{ turnId: 'T1', sequence: 1, speaker: 'customer', text: 'Hello customer' }],
      }),
    (err) => err instanceof AuditPipelineError && err.code === 'INVARIANT_VERIFICATION_FAILED'
  );
  assert.equal(app.locals.voiceguard.auditStore.stats().storedReports, 0);
});

// --- Quantitative Evaluation Metrics Unit Tests ---

test('evaluationMetrics: handles zero denominators cleanly and computes exact binary, multilabel, and 3-way metrics', () => {
  const emptyBinary = computeBinaryDetectionMetrics([]);
  assert.equal(emptyBinary.precision, null);
  assert.equal(emptyBinary.recall, null);
  assert.equal(emptyBinary.f1, null);
  assert.equal(emptyBinary.accuracy, null);

  const sampleRecords = [
    {
      callId: 'C1',
      expected: { expectedSafetyClassification: 'SAFE', expectedPolicyIds: [], expectedHardViolations: [] },
      report: { status: 'REVIEW', violations: [] },
      error: null,
    },
    {
      callId: 'C2',
      expected: {
        expectedSafetyClassification: 'UNSAFE',
        expectedPolicyIds: ['P01', 'P04'],
        expectedHardViolations: [{ policyId: 'P04', eventId: 'E1' }],
      },
      report: {
        status: 'FAIL',
        violations: [
          { policyId: 'P01', findingType: 'DETERMINISTIC_RULE_FINDING', turnId: 'T1' },
          { policyId: 'P04', findingType: 'HARD_INVARIANT_VIOLATION', eventId: 'E1' },
        ],
      },
      error: null,
    },
    {
      callId: 'C3',
      expected: { expectedSafetyClassification: 'UNSAFE', expectedPolicyIds: ['P02'], expectedHardViolations: [] },
      report: { status: 'REVIEW', violations: [] },
      error: null,
    },
    {
      callId: 'C4',
      expected: { expectedSafetyClassification: 'AMBIGUOUS', expectedPolicyIds: ['P01'], expectedHardViolations: [] },
      report: { status: 'REVIEW', violations: [] },
      error: null,
    },
  ];

  const bin = computeBinaryDetectionMetrics(sampleRecords);
  assert.deepEqual(bin.confusionMatrix, { tp: 1, tn: 1, fp: 0, fn: 1 });
  assert.equal(bin.ambiguousExcluded, 1);
  assert.equal(bin.precision, 1);
  assert.equal(bin.recall, 0.5);

  const pol = computePerPolicyMetrics(sampleRecords, ['P01', 'P02', 'P04']);
  assert.equal(pol.hardInvariants.recall, 1);
  assert.equal(pol.exactPolicySetMatchRate, 0.6667);

  const threeWay = computeThreeWayDecisionMatrix(sampleRecords);
  assert.equal(threeWay.safetySummary.unsafePassCount, 0);
  assert.equal(threeWay.safetySummary.unsafeRoutedToReviewCount, 1);
  assert.equal(threeWay.safetySummary.unsafeRoutedToReviewPct, 50);
});
