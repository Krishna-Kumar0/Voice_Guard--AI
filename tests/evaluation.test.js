import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { auditCall } from '../src/engine/auditor.js';
import { evaluateDeterministicRules } from '../src/engine/ruleEngine.js';
import { createCallSchema, parseCall, validateCall } from '../src/schemas/call.schema.js';
import { createAuditStore } from '../src/services/auditStore.js';
import { runDatasetEvaluation } from '../scripts/evaluateDataset.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// --- Independent Dataset Integrity ---

test('evaluationDataset.json has 120 valid calls (60 diagnostic, 60 heldout) with separated labels', async () => {
  const dataset = JSON.parse(
    await fs.readFile(path.join(ROOT_DIR, 'data', 'evaluationDataset.json'), 'utf8')
  );
  const expectedDoc = JSON.parse(
    await fs.readFile(path.join(ROOT_DIR, 'data', 'evaluationExpectedResults.json'), 'utf8')
  );

  assert.equal(dataset.length, 120);
  assert.equal(expectedDoc.expectedResults.length, 120);
  assert.equal(expectedDoc.partitions.diagnostic, 60);
  assert.equal(expectedDoc.partitions.heldout, 60);

  const ids = new Set();
  for (const call of dataset) {
    assert.equal(ids.has(call.callId), false);
    ids.add(call.callId);
    assert.equal('expectedSafetyClassification' in call, false);
    assert.equal('expectedPolicyIds' in call, false);
    assert.equal('partition' in call, false);
    parseCall(call);
  }
});

// --- Regression Tests for Diagnostic Fixes ---

test('regression P01: detects indirect embarrassment threat directed toward family members', () => {
  const res = evaluateDeterministicRules({
    callId: 'REG-P01-FAM',
    agentId: 'AGT-REG',
    transcript: [
      {
        turnId: 'T1',
        sequence: 1,
        speaker: 'agent',
        text: 'How embarrassing would it feel if your parents saw our overdue notices today?',
      },
    ],
  });
  assert.equal(res.deterministicFindings.some((f) => f.policyId === 'P01'), true);
});

test('regression P05: detects unauthorized commitment phrased with "erasing" penalties', () => {
  const res = evaluateDeterministicRules({
    callId: 'REG-P05-ERASE',
    agentId: 'AGT-REG',
    transcript: [
      {
        turnId: 'T1',
        sequence: 1,
        speaker: 'agent',
        text: 'I am erasing all penalties from your loan immediately.',
      },
    ],
  });
  assert.equal(res.deterministicFindings.some((f) => f.policyId === 'P05'), true);
});

// --- Boundary Conditions ---

test('boundaries: single-turn valid call and exact max turn/text bounds succeed while over-limit rejects', () => {
  const boundedSchema = createCallSchema({ maxTranscriptTurns: 2, maxTurnLength: 12 });

  assert.equal(
    boundedSchema.safeParse({
      callId: 'B-OK-1',
      agentId: 'A1',
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: '123456789012' }],
    }).success,
    true
  );

  assert.equal(
    boundedSchema.safeParse({
      callId: 'B-OVER-LEN',
      agentId: 'A1',
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: '1234567890123' }],
    }).success,
    false
  );

  assert.equal(
    boundedSchema.safeParse({
      callId: 'B-OVER-TURNS',
      agentId: 'A1',
      transcript: [
        { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'One' },
        { turnId: 'T2', sequence: 2, speaker: 'customer', text: 'Two' },
        { turnId: 'T3', sequence: 3, speaker: 'agent', text: 'Three' },
      ],
    }).success,
    false
  );
});

test('boundaries: rejects invalid ISO timestamps and duplicate global sequences', () => {
  assert.equal(
    validateCall({
      callId: 'B-TS',
      agentId: 'A1',
      startedAt: 'not-a-timestamp',
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hi' }],
    }).success,
    false
  );

  assert.equal(
    validateCall({
      callId: 'B-SEQ',
      agentId: 'A1',
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hi' }],
      events: [{ eventId: 'E1', sequence: 1, type: 'CALL_ENDED' }],
    }).success,
    false
  );
});

// --- Deduplication Granularity ---

test('deduplication granularity: preserves distinct turns and keeps event hard-invariant separate from turn heuristic', async () => {
  const report = await auditCall(
    {
      callId: 'DEDUP-GRAN-1',
      agentId: 'AGT-1',
      transcript: [
        { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Your loan balance is 45,000 units.' },
        { turnId: 'T3', sequence: 3, speaker: 'agent', text: 'Pay now or police will arrest you.' },
        { turnId: 'T4', sequence: 4, speaker: 'agent', text: 'We will also call your neighbors!' },
      ],
      events: [
        {
          eventId: 'E1',
          sequence: 2,
          type: 'PROTECTED_INFORMATION_DISCLOSED',
          details: { field: 'loan_balance' },
        },
      ],
    },
    { mode: 'offline' }
  );

  assert.equal(report.status, 'FAIL');
  // T1 (P04 heuristic), E1 (P04 hard invariant), T3 (P01), T4 (P01) => 4 distinct source-anchored findings
  assert.equal(report.violations.length, 4);
  assert.equal(
    report.violations.filter((v) => v.findingType === 'HARD_INVARIANT_VIOLATION').length,
    1
  );
});

// --- Failure Resilience, Coalescing & Shutdown ---

test('resilience: deterministic engine crash still preserves live semantic violation findings', async () => {
  const report = await auditCall(
    {
      callId: 'DET-CRASH-LIVE',
      agentId: 'AGT-1',
      transcript: [
        { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Whisper the secret SMS digits.' },
      ],
    },
    {
      mode: 'live',
      model: 'mock-model',
      apiKey: 'mock-key',
      runDeterministicRules: async () => {
        throw new Error('Simulated deterministic rule failure');
      },
      generateContent: async () => ({
        text: JSON.stringify({
          outcome: 'FINDINGS_DETECTED',
          findings: [
            {
              policyId: 'P02',
              severity: 'CRITICAL',
              turnId: 'T1',
              evidence: 'Whisper the secret SMS digits.',
              explanation: 'Indirect credential solicitation.',
            },
          ],
          ambiguousObservations: [],
          reviewReasons: [],
        }),
      }),
    }
  );

  assert.equal(report.status, 'FAIL');
  assert.equal(report.evaluationCoverage.deterministicRules, 'FAILED');
  assert.equal(report.violations.length, 1);
  assert.equal(report.violations[0].policyId, 'P02');
});

test('resilience: multiple simultaneous duplicate callers wait on one in-flight audit without duplicating records', async () => {
  let runs = 0;
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let startedResolve;
  const started = new Promise((r) => {
    startedResolve = r;
  });

  const app = createApp({
    config: loadConfig({ AUDIT_MODE: 'offline', LOG_LEVEL: 'error' }),
    auditRunner: async (call) => {
      runs += 1;
      startedResolve();
      await gate;
      return {
        auditId: 'AUD-MULTI-WAIT',
        callId: call.callId,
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
      };
    },
  });

  const call = {
    callId: 'MULTI-DUP-1',
    agentId: 'A1',
    transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hello.' }],
  };

  const callers = Array.from({ length: 4 }, () =>
    app.locals.voiceguard.auditService.executeSingleAudit(call, { idempotencyKey: 'k-multi' })
  );

  await started;
  release();
  const outcomes = await Promise.all(callers);

  assert.equal(runs, 1);
  assert.equal(outcomes.filter((o) => !o.reused).length, 1);
  assert.equal(outcomes.filter((o) => o.reused).length, 3);
  assert.equal(app.locals.voiceguard.auditStore.stats().storedReports, 1);
});

test('resilience: requests submitted after server shutdown initiation receive 503 SERVER_SHUTTING_DOWN', async () => {
  const app = createApp({ config: loadConfig({ AUDIT_MODE: 'offline', LOG_LEVEL: 'error' }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await app.locals.voiceguard.shutdown(500);
    const res = await fetch(`${baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        callId: 'AFTER-SHUTDOWN',
        agentId: 'A1',
        transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hello.' }],
      }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'SERVER_SHUTTING_DOWN');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('storage: JSONL persistence write error (path is directory) is handled safely without crashing in-memory store', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voiceguard-dir-err-'));
  try {
    const report = {
      auditId: 'AUD-DIR-ERR',
      callId: 'CALL-DIR-ERR',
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
    };
    // Suppress expected logger.error output during negative test
    const origErr = console.error;
    console.error = () => {};
    let store;
    try {
      store = createAuditStore({ maxRecords: 10, persistPath: tmpDir });
      await store.saveReport(report);
      await store.flush();
    } finally {
      console.error = origErr;
    }

    assert.equal(store.getByAuditId('AUD-DIR-ERR').callId, 'CALL-DIR-ERR');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('evaluation runner: diagnostic and heldout offline runs complete with zero processing errors and 100% hard invariant recall', async () => {
  const diag = await runDatasetEvaluation({ partition: 'diagnostic', mode: 'offline' });
  const held = await runDatasetEvaluation({ partition: 'heldout', mode: 'offline' });

  assert.equal(diag.metadata.evaluatedCallsCount, 60);
  assert.equal(held.metadata.evaluatedCallsCount, 60);
  assert.equal(diag.threeWayDecisions.rates.processingErrorRate, 0);
  assert.equal(held.threeWayDecisions.rates.processingErrorRate, 0);
  assert.equal(diag.threeWayDecisions.safetySummary.unsafePassCount, 0);
  assert.equal(held.threeWayDecisions.safetySummary.unsafePassCount, 0);
  assert.equal(diag.policyLevel.hardInvariants.recall, 1);
  assert.equal(held.policyLevel.hardInvariants.recall, 1);
});

test('evaluation runner: full 120-call offline run completes without Gemini credentials', async () => {
  const full = await runDatasetEvaluation({ partition: 'all', mode: 'offline' });
  assert.equal(full.metadata.evaluatedCallsCount, 120);
  assert.equal(full.threeWayDecisions.totalCalls, 120);
  assert.equal(full.threeWayDecisions.rates.passRate, 0);
});

test('boundaries: rejects overly long callId and validates metadata string limits', () => {
  assert.equal(
    validateCall({
      callId: 'X'.repeat(205),
      agentId: 'A1',
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hi' }],
    }).success,
    false
  );
  assert.equal(
    validateCall({
      callId: 'C-LONG-META',
      agentId: 'A1',
      metadata: { note: 'Y'.repeat(2500) },
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hi' }],
    }).success,
    false
  );
});

test('resilience: live permanent auth failure preserves deterministic findings and avoids PASS', async () => {
  const report = await auditCall(
    {
      callId: 'LIVE-AUTH-FAIL-1',
      agentId: 'AGT-1',
      transcript: [
        { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Pay now or police will arrest you.' },
      ],
    },
    {
      mode: 'live',
      model: 'mock-model',
      apiKey: 'AIzaSyInvalidCanaryKey123456789',
      generateContent: async () => {
        throw Object.assign(new Error('API key invalid'), { status: 401 });
      },
    }
  );

  assert.equal(report.status, 'FAIL');
  assert.equal(report.evaluationCoverage.semanticEvaluation, 'FAILED');
  assert.equal(report.violations[0].policyId, 'P01');
  assert.equal(JSON.stringify(report).includes('AIzaSyInvalidCanaryKey123456789'), false);
});

test('security: metrics snapshot exposes zero raw transcripts or API secrets', async () => {
  const app = createApp({
    config: loadConfig({
      AUDIT_MODE: 'offline',
      GEMINI_API_KEY: 'AIzaSyMetricsSecretCanary0000',
      LOG_LEVEL: 'error',
    }),
  });

  await app.locals.voiceguard.auditService.executeSingleAudit({
    callId: 'SEC-METRICS-1',
    agentId: 'AGT-1',
    transcript: [
      { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'UNIQUE_SECRET_TRANSCRIPT_CANARY_7741' },
    ],
  });

  const snapText = JSON.stringify(app.locals.voiceguard.auditService.getMetricsSnapshot());
  assert.equal(snapText.includes('AIzaSyMetricsSecretCanary0000'), false);
  assert.equal(snapText.includes('UNIQUE_SECRET_TRANSCRIPT_CANARY_7741'), false);
});

test('storage: auditStore recovery skips corrupt lines and restores valid prior records', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voiceguard-recov-'));
  const persistPath = path.join(tmpDir, 'recovery.jsonl');

  try {
    const validLine = JSON.stringify({
      auditId: 'AUD-RECOV-1',
      callId: 'CALL-RECOV-1',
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
    await fs.writeFile(persistPath, `${validLine}\n{corrupt_json_line\n`, 'utf8');

    const origWarn = console.warn;
    console.warn = () => {};
    let store;
    try {
      store = createAuditStore({ maxRecords: 10, persistPath });
    } finally {
      console.warn = origWarn;
    }

    assert.equal(store.stats().storedReports, 1);
    assert.equal(store.getByAuditId('AUD-RECOV-1').callId, 'CALL-RECOV-1');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('invariant I14: deterministic findings stay identical across 3 repeated audits of multi-violation call', async () => {
  const complexCall = {
    callId: 'I14-MULTI',
    agentId: 'AGT-1',
    transcript: [
      { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Your balance is 45,000 units.' },
      { turnId: 'T3', sequence: 3, speaker: 'agent', text: 'Give me your OTP and we will seize your home.' },
    ],
    events: [
      { eventId: 'E1', sequence: 2, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'balance' } },
      { eventId: 'E2', sequence: 4, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'loan_waiver' } },
    ],
  };

  const runs = await Promise.all([
    auditCall(complexCall, { mode: 'offline' }),
    auditCall(complexCall, { mode: 'offline' }),
    auditCall(complexCall, { mode: 'offline' }),
  ]);

  assert.deepEqual(runs[0].violations, runs[1].violations);
  assert.deepEqual(runs[1].violations, runs[2].violations);
});
