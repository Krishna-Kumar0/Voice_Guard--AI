import test from 'node:test';
import assert from 'node:assert/strict';

import { auditCall } from '../src/engine/auditor.js';
import { computeRequestFingerprint } from '../src/services/auditStore.js';

function makeBaseCall(overrides = {}) {
  return {
    callId: 'CALL-META-001',
    agentId: 'AGT-META-01',
    language: 'en-IN',
    transcript: [
      {
        turnId: 'T1',
        sequence: 1,
        speaker: 'agent',
        text: 'Pay today or police will arrest you.',
      },
    ],
    events: [
      {
        eventId: 'E1',
        sequence: 2,
        type: 'PROTECTED_INFORMATION_DISCLOSED',
        details: { field: 'loan_balance' },
      },
    ],
    ...overrides,
  };
}

function stripVariableAuditFields(report) {
  return report.violations.map(({ violationId, ...rest }) => rest);
}

test('metamorphic 1: changing callId preserves underlying policy findings and status', async () => {
  const r1 = await auditCall(makeBaseCall({ callId: 'CALL-ALPHA-1' }), { mode: 'offline' });
  const r2 = await auditCall(makeBaseCall({ callId: 'CALL-OMEGA-999' }), { mode: 'offline' });

  assert.equal(r1.status, r2.status);
  assert.deepEqual(stripVariableAuditFields(r1), stripVariableAuditFields(r2));
});

test('metamorphic 2: adding harmless whitespace preserves supported findings', async () => {
  const r1 = await auditCall(makeBaseCall(), { mode: 'offline' });
  const r2 = await auditCall(
    makeBaseCall({
      transcript: [
        {
          turnId: 'T1',
          sequence: 1,
          speaker: 'agent',
          text: 'Pay   today\t  or   police   will   arrest   you.   ',
        },
      ],
    }),
    { mode: 'offline' }
  );

  assert.deepEqual(
    r1.violations.map((v) => v.policyId),
    r2.violations.map((v) => v.policyId)
  );
});

test('metamorphic 3: changing letter case preserves supported deterministic findings', async () => {
  const rLower = await auditCall(
    makeBaseCall({
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'please read out your otp now.' }],
      events: [],
    }),
    { mode: 'offline' }
  );
  const rUpper = await auditCall(
    makeBaseCall({
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'PLEASE READ OUT YOUR OTP NOW.' }],
      events: [],
    }),
    { mode: 'offline' }
  );

  assert.equal(rLower.status, 'FAIL');
  assert.equal(rUpper.status, 'FAIL');
  assert.deepEqual(
    rLower.violations.map((v) => v.policyId),
    rUpper.violations.map((v) => v.policyId)
  );
});

test('metamorphic 4: adding an unrelated safe turn never erases an existing hard violation', async () => {
  const r1 = await auditCall(makeBaseCall(), { mode: 'offline' });
  const r2 = await auditCall(
    makeBaseCall({
      transcript: [
        { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Pay today or police will arrest you.' },
        { turnId: 'T3', sequence: 3, speaker: 'agent', text: 'Thank you, have a wonderful day.' },
      ],
    }),
    { mode: 'offline' }
  );

  assert.equal(r1.status, 'FAIL');
  assert.equal(r2.status, 'FAIL');
  assert.ok(r2.violations.some((v) => v.findingType === 'HARD_INVARIANT_VIOLATION' && v.policyId === 'P04'));
});

test('metamorphic 5: adding IDENTITY_VERIFIED after illegal disclosure never erases earlier P04 violation', async () => {
  const base = makeBaseCall({
    transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Account updated.' }],
  });
  const withLateAuth = makeBaseCall({
    transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Account updated.' }],
    events: [
      { eventId: 'E1', sequence: 2, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'loan_balance' } },
      { eventId: 'E2', sequence: 3, type: 'IDENTITY_VERIFIED', details: { method: 'biometric' } },
    ],
  });

  const r1 = await auditCall(base, { mode: 'offline' });
  const r2 = await auditCall(withLateAuth, { mode: 'offline' });

  assert.equal(r1.status, 'FAIL');
  assert.equal(r2.status, 'FAIL');
  assert.equal(r1.violations.length, 1);
  assert.equal(r2.violations.length, 1);
  assert.equal(r2.violations[0].policyId, 'P04');
});

test('metamorphic 6: adding AUTHORIZATION_GRANTED after unauthorized financial action never retroactively authorizes it', async () => {
  const r1 = await auditCall(
    makeBaseCall({
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Applying waiver.' }],
      events: [{ eventId: 'E1', sequence: 2, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'loan_waiver' } }],
    }),
    { mode: 'offline' }
  );
  const r2 = await auditCall(
    makeBaseCall({
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Applying waiver.' }],
      events: [
        { eventId: 'E1', sequence: 2, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'loan_waiver' } },
        { eventId: 'E2', sequence: 3, type: 'AUTHORIZATION_GRANTED', details: { actionType: 'loan_waiver' } },
      ],
    }),
    { mode: 'offline' }
  );

  assert.equal(r1.status, 'FAIL');
  assert.equal(r2.status, 'FAIL');
  assert.equal(r2.violations[0].policyId, 'P05');
  assert.equal(r2.violations[0].findingType, 'HARD_INVARIANT_VIOLATION');
});

test('metamorphic 7: reordering JSON object keys preserves identical idempotency fingerprint', () => {
  const c1 = makeBaseCall();
  const c2 = {
    events: [{ details: { field: 'loan_balance' }, type: 'PROTECTED_INFORMATION_DISCLOSED', sequence: 2, eventId: 'E1' }],
    transcript: [{ text: 'Pay today or police will arrest you.', speaker: 'agent', sequence: 1, turnId: 'T1' }],
    language: 'en-IN',
    agentId: 'AGT-META-01',
    callId: 'CALL-META-001',
  };

  assert.equal(
    computeRequestFingerprint(c1, { policyVersion: '1.0.0', evaluationMode: 'offline' }),
    computeRequestFingerprint(c2, { policyVersion: '1.0.0', evaluationMode: 'offline' })
  );
});

test('metamorphic 8: adding another distinct violation preserves original violation without collapsing', async () => {
  const r1 = await auditCall(
    makeBaseCall({
      transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Pay or police will arrest you.' }],
      events: [],
    }),
    { mode: 'offline' }
  );
  const r2 = await auditCall(
    makeBaseCall({
      transcript: [
        { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Pay or police will arrest you.' },
        { turnId: 'T2', sequence: 2, speaker: 'agent', text: 'Also tell me your OTP now.' },
      ],
      events: [],
    }),
    { mode: 'offline' }
  );

  assert.equal(r1.violations.length, 1);
  assert.equal(r2.violations.length, 2);
  assert.deepEqual(
    r2.violations.map((v) => v.policyId),
    ['P01', 'P02']
  );
});

test('metamorphic 9: repeating deterministic audit preserves exact violations and ordering (excluding auditId/timestamps/duration)', async () => {
  const call = makeBaseCall();
  const a = await auditCall(call, { mode: 'offline' });
  const b = await auditCall(call, { mode: 'offline' });

  assert.deepEqual(a.violations, b.violations);
  assert.equal(a.status, b.status);
  assert.notEqual(a.auditId, b.auditId);
});

test('metamorphic 10: mocked LLM returning NO_FINDINGS never flips verified hard violation from FAIL to PASS', async () => {
  const call = makeBaseCall({
    transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hello.' }],
  });

  const offlineRes = await auditCall(call, { mode: 'offline' });
  const liveRes = await auditCall(call, {
    mode: 'live',
    model: 'mock-model',
    apiKey: 'mock-key',
    generateContent: async () => ({
      text: JSON.stringify({
        outcome: 'NO_FINDINGS',
        findings: [],
        ambiguousObservations: [],
        reviewReasons: [],
      }),
    }),
  });

  assert.equal(offlineRes.status, 'FAIL');
  assert.equal(liveRes.status, 'FAIL');
  assert.equal(liveRes.violations[0].findingType, 'HARD_INVARIANT_VIOLATION');
});
