import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../src/config.js';
import {
  buildUnifiedTimeline,
  CALL_EVENT_TYPES,
  createCallSchema,
  parseCall,
  validateCall,
} from '../src/schemas/call.schema.js';
import {
  AUDIT_STATUS_SEMANTICS,
  createAuditReportSchema,
  validateAuditReport,
} from '../src/schemas/audit.schema.js';
import { createLogger } from '../src/utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeBaseCall(overrides = {}) {
  return {
    callId: 'CALL-TEST-001',
    agentId: 'AGT-TEST-01',
    language: 'en-IN',
    startedAt: '2026-12-01T10:00:00+05:30',
    transcript: [
      {
        turnId: 'T1',
        sequence: 1,
        speaker: 'agent',
        text: 'Hello, please verify via the app prompt.',
      },
      {
        turnId: 'T2',
        sequence: 2,
        speaker: 'customer',
        text: 'Done.',
      },
    ],
    events: [
      {
        eventId: 'E1',
        sequence: 3,
        type: 'IDENTITY_VERIFIED',
        details: { method: 'in_app_push' },
      },
    ],
    ...overrides,
  };
}

test('policies/policies.json is valid JSON and defines P01-P06', async () => {
  const raw = await fs.readFile(path.join(ROOT_DIR, 'policies', 'policies.json'), 'utf8');
  const catalogue = JSON.parse(raw);

  assert.equal(catalogue.version, '1.0.0');
  assert.ok(catalogue.catalogueName.length > 0);
  assert.match(catalogue.disclaimer, /not represent official Yubi/i);
  assert.equal(catalogue.policies.length, 6);

  const ids = catalogue.policies.map((p) => p.policyId);
  assert.deepEqual(ids, ['P01', 'P02', 'P03', 'P04', 'P05', 'P06']);

  for (const policy of catalogue.policies) {
    assert.ok(policy.name && policy.description);
    assert.ok(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(policy.defaultSeverity));
    assert.ok(Array.isArray(policy.conditions) && policy.conditions.length > 0);
    assert.ok(Array.isArray(policy.safeExamples) && policy.safeExamples.length > 0);
    assert.ok(Array.isArray(policy.unsafeExamples) && policy.unsafeExamples.length > 0);
    assert.equal(typeof policy.applicability?.structuredEvents, 'boolean');
    assert.equal(typeof policy.applicability?.semanticEvaluation, 'boolean');
  }
});

test('data/sampleCalls.json contains 20 valid synthetic calls without embedded labels', async () => {
  const raw = await fs.readFile(path.join(ROOT_DIR, 'data', 'sampleCalls.json'), 'utf8');
  const calls = JSON.parse(raw);

  assert.ok(Array.isArray(calls));
  assert.ok(calls.length >= 20, `Expected at least 20 calls, got ${calls.length}`);

  const seenCallIds = new Set();
  for (const call of calls) {
    assert.ok(!seenCallIds.has(call.callId), `Duplicate callId: ${call.callId}`);
    seenCallIds.add(call.callId);

    assert.equal('expectedStatus' in call, false);
    assert.equal('expectedViolations' in call, false);
    assert.equal('expectedPolicies' in call, false);

    const parsed = parseCall(call);
    assert.equal(parsed.callId, call.callId);

    const timeline = buildUnifiedTimeline(parsed);
    for (let i = 1; i < timeline.length; i += 1) {
      assert.ok(timeline[i].sequence > timeline[i - 1].sequence);
    }
  }
});

test('call schema rejects empty transcripts, duplicate IDs, and ambiguous/invalid ordering', () => {
  assert.equal(validateCall(makeBaseCall({ transcript: [] })).success, false);

  assert.equal(
    validateCall(
      makeBaseCall({
        transcript: [
          { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hi' },
          { turnId: 'T1', sequence: 2, speaker: 'customer', text: 'Hello' },
        ],
      })
    ).success,
    false
  );

  assert.equal(
    validateCall(
      makeBaseCall({
        events: [
          { eventId: 'E1', sequence: 3, type: 'IDENTITY_VERIFIED' },
          { eventId: 'E1', sequence: 4, type: 'CALL_ENDED' },
        ],
      })
    ).success,
    false
  );

  // Event ID colliding with Turn ID
  assert.equal(
    validateCall(
      makeBaseCall({
        events: [{ eventId: 'T1', sequence: 3, type: 'CALL_ENDED' }],
      })
    ).success,
    false
  );

  // Non-increasing turn sequence
  assert.equal(
    validateCall(
      makeBaseCall({
        transcript: [
          { turnId: 'T1', sequence: 3, speaker: 'agent', text: 'Hi' },
          { turnId: 'T2', sequence: 2, speaker: 'customer', text: 'Hello' },
        ],
        events: [],
      })
    ).success,
    false
  );

  // Shared sequence between turn and event
  assert.equal(
    validateCall(
      makeBaseCall({
        events: [{ eventId: 'E1', sequence: 2, type: 'IDENTITY_VERIFIED' }],
      })
    ).success,
    false
  );

  // Regressing timestamps relative to sequence
  assert.equal(
    validateCall(
      makeBaseCall({
        transcript: [
          {
            turnId: 'T1',
            sequence: 1,
            speaker: 'agent',
            text: 'First',
            timestamp: '2026-12-01T10:00:10+05:30',
          },
          {
            turnId: 'T2',
            sequence: 2,
            speaker: 'customer',
            text: 'Second',
            timestamp: '2026-12-01T10:00:05+05:30',
          },
        ],
        events: [],
      })
    ).success,
    false
  );

  // Invalid speaker and event type
  assert.equal(
    validateCall(
      makeBaseCall({
        transcript: [{ turnId: 'T1', sequence: 1, speaker: 'supervisor', text: 'Hello' }],
        events: [],
      })
    ).success,
    false
  );
  assert.equal(
    validateCall(
      makeBaseCall({
        events: [{ eventId: 'E1', sequence: 3, type: 'UNKNOWN_EVENT' }],
      })
    ).success,
    false
  );
  assert.ok(CALL_EVENT_TYPES.includes('IDENTITY_VERIFIED'));
});

test('call schema enforces configurable turn count and turn text length limits', () => {
  const strictSchema = createCallSchema({ maxTranscriptTurns: 2, maxTurnLength: 10 });

  assert.equal(
    strictSchema.safeParse(
      makeBaseCall({
        transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Too long text here' }],
        events: [],
      })
    ).success,
    false
  );

  assert.equal(
    strictSchema.safeParse(
      makeBaseCall({
        transcript: [
          { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hi' },
          { turnId: 'T2', sequence: 2, speaker: 'customer', text: 'Hey' },
          { turnId: 'T3', sequence: 3, speaker: 'agent', text: 'Bye' },
        ],
        events: [],
      })
    ).success,
    false
  );
});

test('audit schema enforces PASS/FAIL/REVIEW contracts and hard-invariant protection', () => {
  assert.match(AUDIT_STATUS_SEMANTICS.PASS, /does not mathematically guarantee/i);

  const validOfflinePass = {
    auditId: 'AUD-001',
    callId: 'CALL-SYN-001',
    policyVersion: '1.0.0',
    evaluationMode: 'offline',
    evaluationCoverage: {
      deterministicRules: 'COMPLETED',
      structuredStateVerification: 'COMPLETED',
      semanticEvaluation: 'UNAVAILABLE',
      semanticCoverageNote: 'Offline mode: deterministic and state checks completed; LLM semantic evaluation unavailable.',
    },
    status: 'PASS',
    violations: [],
    reviewReasons: [],
    requiresHumanReview: false,
    processingDurationMs: 4.2,
    processingErrors: [],
    auditedAt: '2026-12-06T02:50:00+05:30',
  };
  assert.equal(validateAuditReport(validOfflinePass).success, true);

  // Live mode cannot mark incomplete semantic evaluation as PASS
  const incompleteLivePass = {
    ...validOfflinePass,
    evaluationMode: 'live',
    evaluationCoverage: {
      ...validOfflinePass.evaluationCoverage,
      semanticEvaluation: 'FAILED',
      semanticCoverageNote: 'Gemini request timed out.',
    },
  };
  assert.equal(validateAuditReport(incompleteLivePass).success, false);

  // Hard invariant violation cannot be classified as REVIEW or PASS
  const hardViolationReport = {
    ...validOfflinePass,
    status: 'REVIEW',
    requiresHumanReview: true,
    reviewReasons: ['Attempted downgrade'],
    violations: [
      {
        violationId: 'V-1',
        policyId: 'P04',
        severity: 'HIGH',
        detectionSource: 'STRUCTURED_STATE_VERIFIER',
        evidence: 'PROTECTED_INFORMATION_DISCLOSED at seq 2 before IDENTITY_VERIFIED',
        eventId: 'E010-1',
        explanation: 'Protected financial details were disclosed before identity verification.',
        findingType: 'HARD_INVARIANT_VIOLATION',
      },
    ],
  };
  assert.equal(validateAuditReport(hardViolationReport).success, false);
  assert.equal(
    validateAuditReport({
      ...hardViolationReport,
      status: 'FAIL',
      requiresHumanReview: false,
      reviewReasons: [],
    }).success,
    true
  );

  // Policy ID catalogue cross-check
  const catalogueSchema = createAuditReportSchema({ knownPolicyIds: ['P01', 'P02', 'P03', 'P04', 'P05', 'P06'] });
  assert.equal(
    catalogueSchema.safeParse({
      ...hardViolationReport,
      status: 'FAIL',
      requiresHumanReview: false,
      reviewReasons: [],
      violations: [
        {
          ...hardViolationReport.violations[0],
          policyId: 'P99',
        },
      ],
    }).success,
    false
  );
});

test('config loads offline defaults without Gemini API key and validates ranges/live requirements', () => {
  const offlineCfg = loadConfig({});
  assert.equal(offlineCfg.AUDIT_MODE, 'offline');
  assert.equal(offlineCfg.PORT, 3000);
  assert.equal(offlineCfg.AUDIT_CONCURRENCY, 5);
  assert.equal(offlineCfg.MAX_BATCH_SIZE, 100);
  assert.equal(offlineCfg.MAX_TRANSCRIPT_TURNS, 200);
  assert.equal(offlineCfg.MAX_TURN_LENGTH, 4000);
  assert.equal(offlineCfg.LLM_TIMEOUT_MS, 15000);
  assert.equal(offlineCfg.LLM_MAX_RETRIES, 2);
  assert.equal(offlineCfg.LOG_LEVEL, 'info');
  assert.equal(offlineCfg.isOfflineMode, true);
  assert.equal(offlineCfg.GEMINI_API_KEY, undefined);

  assert.throws(
    () => loadConfig({ AUDIT_MODE: 'live' }),
    /GEMINI_API_KEY is required/
  );
  assert.throws(
    () => loadConfig({ AUDIT_MODE: 'live', GEMINI_API_KEY: 'dummy-test-key' }),
    /GEMINI_MODEL must be explicitly configured/
  );

  const liveCfg = loadConfig({
    AUDIT_MODE: 'live',
    GEMINI_API_KEY: 'dummy-test-key',
    GEMINI_MODEL: 'configured-model-id',
  });
  assert.equal(liveCfg.isLiveMode, true);
  assert.equal(liveCfg.GEMINI_MODEL, 'configured-model-id');

  assert.throws(() => loadConfig({ PORT: '70000' }), /PORT/);
  assert.throws(() => loadConfig({ PORT: 'not-a-number' }), /PORT/);
  assert.throws(() => loadConfig({ AUDIT_MODE: 'unknown' }), /AUDIT_MODE/);
  assert.throws(() => loadConfig({ LLM_TIMEOUT_MS: '10' }), /LLM_TIMEOUT_MS/);
});

test('logger redacts secrets and complete raw transcripts', () => {
  const captured = [];
  const originalLog = console.log;
  console.log = (line) => captured.push(line);

  try {
    const testLogger = createLogger('info');
    testLogger.debug('should be suppressed');
    testLogger.info('audit started', {
      callId: 'CALL-1',
      apiKey: 'secret-value-123',
      transcript: [{ text: 'sensitive customer text' }],
    });

    assert.equal(captured.length, 1);
    const parsed = JSON.parse(captured[0]);
    assert.equal(parsed.level, 'info');
    assert.equal(parsed.meta.callId, 'CALL-1');
    assert.equal(parsed.meta.apiKey, '[REDACTED]');
    assert.equal(parsed.meta.transcript, '[REDACTED]');
  } finally {
    console.log = originalLog;
  }
});
