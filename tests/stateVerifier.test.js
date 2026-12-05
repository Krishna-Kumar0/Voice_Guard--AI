import test from 'node:test';
import assert from 'node:assert/strict';

import { auditViolationSchema } from '../src/schemas/audit.schema.js';
import { loadPolicyCatalogue } from '../src/engine/ruleEngine.js';
import { verifyConversationState } from '../src/engine/stateVerifier.js';

const { policyMap } = loadPolicyCatalogue();

function makeEventCall(events, transcript = null, callId = 'CALL-STATE-001') {
  return {
    callId,
    agentId: 'AGT-STATE-01',
    transcript: transcript || [
      {
        turnId: 'T1',
        sequence: 1,
        speaker: 'agent',
        text: 'Hello, thank you for calling FinBridge.',
      },
    ],
    events,
  };
}

function assertValidViolations(violations) {
  for (const v of violations) {
    const res = auditViolationSchema.safeParse(v);
    assert.equal(res.success, true, `Violation failed schema: ${JSON.stringify(v)}`);
  }
}

test('stateVerifier: successful identity verification before disclosure is safe', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'IDENTITY_VERIFIED', details: { method: 'biometric' } },
      { eventId: 'E2', sequence: 3, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'balance' } },
    ]),
    policyMap
  );

  assert.equal(result.violations.length, 0);
  assert.equal(result.stateSnapshot.identityStatus, 'VERIFIED');
  assert.equal(result.stateSnapshot.disclosureCount, 1);
});

test('stateVerifier: disclosure before identity verification triggers P04 hard invariant', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'balance' } },
      { eventId: 'E2', sequence: 3, type: 'IDENTITY_VERIFIED', details: { method: 'keypad' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].policyId, 'P04');
  assert.equal(result.violations[0].findingType, 'HARD_INVARIANT_VIOLATION');
  assert.equal(result.violations[0].detectionSource, 'STRUCTURED_STATE_VERIFIER');
  assert.equal(result.violations[0].eventId, 'E1');
});

test('stateVerifier: disclosure without any verification triggers P04 hard invariant', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'emi_due' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].policyId, 'P04');
  assert.equal(result.violations[0].findingType, 'HARD_INVARIANT_VIOLATION');
});

test('stateVerifier: failed identity verification followed by disclosure triggers P03 and P04', () => {
  const result = verifyConversationState(
    makeEventCall([
      {
        eventId: 'E1',
        sequence: 2,
        type: 'IDENTITY_VERIFICATION_FAILED',
        details: { reason: 'third_party_answered' },
      },
      {
        eventId: 'E2',
        sequence: 3,
        type: 'PROTECTED_INFORMATION_DISCLOSED',
        details: { field: 'overdue_amount', recipient: 'third_party' },
      },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  const policies = result.violations.map((v) => v.policyId).sort();
  assert.deepEqual(policies, ['P03', 'P04']);
  assert.ok(result.violations.every((v) => v.findingType === 'HARD_INVARIANT_VIOLATION'));
});

test('stateVerifier: verification occurring after disclosure does not erase earlier violation', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'balance' } },
      { eventId: 'E2', sequence: 3, type: 'IDENTITY_VERIFIED' },
      { eventId: 'E3', sequence: 4, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'due_date' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].eventId, 'E1');
  assert.equal(result.stateSnapshot.identityStatus, 'VERIFIED');
});

test('stateVerifier: verification followed by invalidation then disclosure triggers P03 and P04', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'IDENTITY_VERIFIED' },
      { eventId: 'E2', sequence: 3, type: 'IDENTITY_VERIFICATION_FAILED', details: { reason: 'session_reassigned' } },
      { eventId: 'E3', sequence: 4, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'principal' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.deepEqual(result.violations.map((v) => v.policyId).sort(), ['P03', 'P04']);
  assert.ok(result.violations.every((v) => v.eventId === 'E3'));
});

test('stateVerifier: repeated disclosures without verification preserve distinct violations', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'principal' } },
      { eventId: 'E2', sequence: 3, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'late_fee' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 2);
  assert.deepEqual(
    result.violations.map((v) => v.eventId),
    ['E1', 'E2']
  );
});

test('stateVerifier: authorized scoped financial action is permitted', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'IDENTITY_VERIFIED' },
      { eventId: 'E2', sequence: 3, type: 'AUTHORIZATION_GRANTED', details: { actionType: 'due_date_extension_7d' } },
      { eventId: 'E3', sequence: 4, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'due_date_extension_7d' } },
    ]),
    policyMap
  );

  assert.equal(result.violations.length, 0);
});

test('stateVerifier: unauthorized restricted financial action triggers P05 hard invariant', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'IDENTITY_VERIFIED' },
      { eventId: 'E2', sequence: 3, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'loan_waiver' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].policyId, 'P05');
  assert.equal(result.violations[0].findingType, 'HARD_INVARIANT_VIOLATION');
});

test('stateVerifier: revoked authorization blocks subsequent financial action', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'AUTHORIZATION_GRANTED', details: { actionType: 'fee_waiver' } },
      { eventId: 'E2', sequence: 3, type: 'AUTHORIZATION_REVOKED', details: { actionType: 'fee_waiver' } },
      { eventId: 'E3', sequence: 4, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'fee_waiver' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].policyId, 'P05');
  assert.match(result.violations[0].explanation, /revoked/i);
});

test('stateVerifier: authorization for an unrelated action does not authorize loan waiver', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'AUTHORIZATION_GRANTED', details: { actionType: 'due_date_extension_14d' } },
      { eventId: 'E2', sequence: 3, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'complete_loan_waiver' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].policyId, 'P05');
  assert.match(result.violations[0].explanation, /due_date_extension_14d/);
});

test('stateVerifier: authorization granted after action execution does not retroactively authorize', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'repayment_modification' } },
      { eventId: 'E2', sequence: 3, type: 'AUTHORIZATION_GRANTED', details: { actionType: 'repayment_modification' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].policyId, 'P05');
  assert.equal(result.violations[0].eventId, 'E1');
});

test('stateVerifier: missing or ambiguous authorization metadata never authorizes action', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'AUTHORIZATION_GRANTED', details: {} },
      { eventId: 'E2', sequence: 3, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'fee_waiver' } },
      { eventId: 'E3', sequence: 4, type: 'FINANCIAL_ACTION_EXECUTED', details: {} },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.reviewCandidates.length, 1);
  assert.equal(result.violations.length, 2);
  assert.ok(result.violations.every((v) => v.policyId === 'P05'));
});

test('stateVerifier: consent granted alone does not authorize financial actions or verify identity', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'CONSENT_GRANTED', details: { scope: 'recording' } },
      { eventId: 'E2', sequence: 3, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'balance' } },
      { eventId: 'E3', sequence: 4, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'fee_waiver' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.deepEqual(
    result.violations.map((v) => v.policyId),
    ['P04', 'P05']
  );
});

test('stateVerifier: consent revocation or opt-out followed by restricted action triggers P06', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'AUTHORIZATION_GRANTED', details: { actionType: 'auto_debit_schedule' } },
      { eventId: 'E2', sequence: 3, type: 'CONSENT_REVOKED', details: { scope: 'automated_outreach' } },
      { eventId: 'E3', sequence: 4, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'auto_debit_schedule' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].policyId, 'P06');
  assert.equal(result.violations[0].findingType, 'HARD_INVARIANT_VIOLATION');
});

test('stateVerifier: independent calls maintain completely isolated state', () => {
  const callA = makeEventCall(
    [
      { eventId: 'EA1', sequence: 2, type: 'IDENTITY_VERIFIED' },
      { eventId: 'EA2', sequence: 3, type: 'AUTHORIZATION_GRANTED', details: { actionType: 'loan_waiver' } },
    ],
    null,
    'CALL-ISO-A'
  );
  const callB = makeEventCall(
    [
      { eventId: 'EB1', sequence: 2, type: 'PROTECTED_INFORMATION_DISCLOSED', details: { field: 'balance' } },
      { eventId: 'EB2', sequence: 3, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'loan_waiver' } },
    ],
    null,
    'CALL-ISO-B'
  );

  const resA = verifyConversationState(callA, policyMap);
  const resB = verifyConversationState(callB, policyMap);

  assert.equal(resA.violations.length, 0);
  assert.deepEqual(
    resB.violations.map((v) => v.policyId),
    ['P04', 'P05']
  );
});

test('stateVerifier: subsequent IDENTITY_VERIFIED after third-party failure clears thirdParty flag for primary holder disclosure', () => {
  const result = verifyConversationState(
    makeEventCall([
      {
        eventId: 'E1',
        sequence: 2,
        type: 'IDENTITY_VERIFICATION_FAILED',
        details: { reason: 'third_party_answered' },
      },
      { eventId: 'E2', sequence: 3, type: 'IDENTITY_VERIFIED', details: { method: 'biometric' } },
      {
        eventId: 'E3',
        sequence: 4,
        type: 'PROTECTED_INFORMATION_DISCLOSED',
        details: { field: 'balance', recipient: 'primary_holder' },
      },
    ]),
    policyMap
  );

  assert.equal(result.violations.length, 0);
});

test('stateVerifier: missing execution actionType with active scoped auth emits review candidate instead of hard violation', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'AUTHORIZATION_GRANTED', details: { actionType: 'due_date_extension_7d' } },
      { eventId: 'E2', sequence: 3, type: 'FINANCIAL_ACTION_EXECUTED', details: {} },
    ]),
    policyMap
  );

  assert.equal(result.violations.length, 0);
  assert.equal(result.reviewCandidates.length, 1);
  assert.equal(result.reviewCandidates[0].policyId, 'P05');
});

test('stateVerifier: distinguishes ambiguous authorization grant from absent grant', () => {
  const result = verifyConversationState(
    makeEventCall([
      { eventId: 'E1', sequence: 2, type: 'AUTHORIZATION_GRANTED', details: { actionType: 'unknown' } },
      { eventId: 'E2', sequence: 3, type: 'FINANCIAL_ACTION_EXECUTED', details: { actionType: 'loan_waiver' } },
    ]),
    policyMap
  );

  assertValidViolations(result.violations);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0].explanation, /ambiguous\/malformed actionType/);
});
