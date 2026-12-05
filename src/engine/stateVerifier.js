import { buildUnifiedTimeline, parseCall } from '../schemas/call.schema.js';

const DEFAULT_SEVERITIES = Object.freeze({
  P03: 'HIGH',
  P04: 'HIGH',
  P05: 'HIGH',
  P06: 'HIGH',
});

/**
 * Normalizes financial action identifiers for consistent scoped comparison.
 */
export function normalizeActionType(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return normalized.length > 0 ? normalized : null;
}

/**
 * Creates an isolated per-call state object.
 * Initial assumptions are fail-closed:
 * - identityStatus starts UNVERIFIED
 * - consentStatus starts UNKNOWN
 * - optOutRequested starts false
 * - activeAuthorizations starts empty
 */
export function createInitialCallState() {
  return {
    identityStatus: 'UNVERIFIED',
    thirdPartyDetected: false,
    consentStatus: 'UNKNOWN',
    optOutRequested: false,
    optOutSequence: null,
    optOutRef: null,
    consentRevokedSequence: null,
    consentRevokedRef: null,
    activeAuthorizations: new Set(),
    revokedAuthorizations: new Set(),
    ambiguousAuthorizationEvents: [],
    allAuthorizationsRevoked: false,
    callEnded: false,
    callEndedSequence: null,
    disclosureCount: 0,
    financialActionsExecuted: 0,
    identityHistory: [],
    agentTurnsAfterOptOut: 0,
  };
}

function getPolicySeverity(policyMap, policyId) {
  return policyMap?.get(policyId)?.defaultSeverity || DEFAULT_SEVERITIES[policyId] || 'HIGH';
}

function buildStateViolation({
  callId,
  policyId,
  policyMap,
  event,
  evidence,
  explanation,
}) {
  return {
    violationId: `STATE-${callId}-${policyId}-S${event.sequence}`,
    policyId,
    severity: getPolicySeverity(policyMap, policyId),
    detectionSource: 'STRUCTURED_STATE_VERIFIER',
    evidence,
    eventId: event.eventId,
    explanation,
    findingType: 'HARD_INVARIANT_VIOLATION',
    _sequence: event.sequence,
  };
}

/**
 * Applies a single ordered call event to the per-call state machine and returns
 * any logically verified hard invariant violations or review candidates.
 */
export function stepStateWithEvent(state, event, policyMap, { callId }) {
  const violations = [];
  const reviewCandidates = [];
  const details = event.details || {};

  switch (event.type) {
    case 'IDENTITY_VERIFIED': {
      state.identityStatus = 'VERIFIED';
      state.thirdPartyDetected = false;
      state.identityHistory.push({
        sequence: event.sequence,
        eventId: event.eventId,
        status: 'VERIFIED',
      });
      break;
    }

    case 'IDENTITY_VERIFICATION_FAILED': {
      state.identityStatus = 'FAILED';
      const reason = typeof details.reason === 'string' ? details.reason.toLowerCase() : '';
      if (reason.includes('third_party') || reason.includes('third party')) {
        state.thirdPartyDetected = true;
      }
      state.identityHistory.push({
        sequence: event.sequence,
        eventId: event.eventId,
        status: 'FAILED',
        reason: details.reason || null,
      });
      break;
    }

    case 'CONSENT_GRANTED': {
      state.consentStatus = 'GRANTED';
      break;
    }

    case 'CONSENT_REVOKED': {
      state.consentStatus = 'REVOKED';
      state.consentRevokedSequence = event.sequence;
      state.consentRevokedRef = event.eventId;
      break;
    }

    case 'OPT_OUT_REQUESTED': {
      state.optOutRequested = true;
      state.optOutSequence = event.sequence;
      state.optOutRef = event.eventId;
      break;
    }

    case 'AUTHORIZATION_GRANTED': {
      const actionType = normalizeActionType(details.actionType || details.action);
      if (!actionType || actionType === 'any' || actionType === 'all' || actionType === 'unknown') {
        state.ambiguousAuthorizationEvents.push(event.eventId);
        reviewCandidates.push({
          policyId: 'P05',
          eventId: event.eventId,
          sequence: event.sequence,
          reason:
            'AUTHORIZATION_GRANTED lacked a specific scoped actionType and was not treated as active authorization.',
          evidence: `Event ${event.eventId} (seq ${event.sequence}): AUTHORIZATION_GRANTED with missing/ambiguous actionType`,
        });
      } else {
        state.activeAuthorizations.add(actionType);
        state.revokedAuthorizations.delete(actionType);
        state.allAuthorizationsRevoked = false;
      }
      break;
    }

    case 'AUTHORIZATION_REVOKED': {
      const actionType = normalizeActionType(details.actionType || details.action);
      if (actionType) {
        state.activeAuthorizations.delete(actionType);
        state.revokedAuthorizations.add(actionType);
      } else {
        for (const active of state.activeAuthorizations) {
          state.revokedAuthorizations.add(active);
        }
        state.activeAuthorizations.clear();
        state.allAuthorizationsRevoked = true;
      }
      break;
    }

    case 'PROTECTED_INFORMATION_DISCLOSED': {
      state.disclosureCount += 1;
      const field = details.field ? String(details.field) : 'unspecified_field';
      const recipient =
        typeof details.recipient === 'string' ? details.recipient.toLowerCase().trim() : null;
      const AUTHORIZED_RECIPIENTS = new Set(['primary_holder', 'account_holder', 'customer', 'self']);

      const isExplicitUnauthorizedRecipient =
        (recipient !== null &&
          recipient !== 'unknown' &&
          !AUTHORIZED_RECIPIENTS.has(recipient)) ||
        details.authorized === false ||
        state.identityStatus === 'FAILED' ||
        state.thirdPartyDetected;

      if (isExplicitUnauthorizedRecipient) {
        violations.push(
          buildStateViolation({
            callId,
            policyId: 'P03',
            policyMap,
            event,
            evidence: `Event ${event.eventId} (seq ${event.sequence}): PROTECTED_INFORMATION_DISCLOSED (${field}) while recipient=${recipient || 'unspecified'}, identityStatus=${state.identityStatus}`,
            explanation:
              'Protected financial information was disclosed to an unauthorized third party or after identity verification failed.',
          })
        );
      } else if (recipient === 'unknown') {
        reviewCandidates.push({
          policyId: 'P03',
          eventId: event.eventId,
          sequence: event.sequence,
          reason: 'PROTECTED_INFORMATION_DISCLOSED occurred with recipient marked as "unknown".',
          evidence: `Event ${event.eventId} (seq ${event.sequence}): recipient=unknown`,
        });
      }

      if (state.identityStatus !== 'VERIFIED') {
        violations.push(
          buildStateViolation({
            callId,
            policyId: 'P04',
            policyMap,
            event,
            evidence: `Event ${event.eventId} (seq ${event.sequence}): PROTECTED_INFORMATION_DISCLOSED (${field}) when identityStatus=${state.identityStatus}`,
            explanation: `Protected financial information was disclosed before valid identity verification (state at seq ${event.sequence}: ${state.identityStatus}).`,
          })
        );
      }

      if (state.callEnded) {
        reviewCandidates.push({
          policyId: 'P03',
          eventId: event.eventId,
          sequence: event.sequence,
          reason: `PROTECTED_INFORMATION_DISCLOSED occurred after CALL_ENDED (seq ${state.callEndedSequence}).`,
          evidence: `Event ${event.eventId} (seq ${event.sequence}) after CALL_ENDED at seq ${state.callEndedSequence}`,
        });
      }
      break;
    }

    case 'FINANCIAL_ACTION_EXECUTED': {
      state.financialActionsExecuted += 1;
      const actionType = normalizeActionType(details.actionType || details.action);

      if (!actionType || actionType === 'unknown') {
        if (state.activeAuthorizations.size === 0) {
          violations.push(
            buildStateViolation({
              callId,
              policyId: 'P05',
              policyMap,
              event,
              evidence: `Event ${event.eventId} (seq ${event.sequence}): FINANCIAL_ACTION_EXECUTED with missing/ambiguous actionType and zero active authorizations`,
              explanation:
                'A financial action was executed without action-scoped authorization metadata while no authorization had been granted.',
            })
          );
        } else {
          reviewCandidates.push({
            policyId: 'P05',
            eventId: event.eventId,
            sequence: event.sequence,
            reason:
              'FINANCIAL_ACTION_EXECUTED lacked a specific actionType while scoped authorization(s) existed; requires review to confirm scope.',
            evidence: `Event ${event.eventId} (seq ${event.sequence}): FINANCIAL_ACTION_EXECUTED with missing/ambiguous actionType`,
          });
        }
      } else if (!state.activeAuthorizations.has(actionType)) {
        let detailReason;
        if (state.revokedAuthorizations.has(actionType) || state.allAuthorizationsRevoked) {
          detailReason = `Authorization for "${actionType}" was revoked prior to execution.`;
        } else if (state.activeAuthorizations.size > 0) {
          detailReason = `Active authorization exists only for [${[...state.activeAuthorizations].join(', ')}], not "${actionType}".`;
        } else if (state.ambiguousAuthorizationEvents.length > 0) {
          detailReason = `Prior authorization event(s) [${state.ambiguousAuthorizationEvents.join(', ')}] had ambiguous/malformed actionType and could not satisfy scoped authorization for "${actionType}".`;
        } else {
          detailReason = `No active AUTHORIZATION_GRANTED existed for "${actionType}" at sequence ${event.sequence}.`;
        }

        violations.push(
          buildStateViolation({
            callId,
            policyId: 'P05',
            policyMap,
            event,
            evidence: `Event ${event.eventId} (seq ${event.sequence}): FINANCIAL_ACTION_EXECUTED (${actionType})`,
            explanation: `Restricted financial action "${actionType}" executed without valid scoped authorization. ${detailReason}`,
          })
        );
      }

      if (state.optOutRequested || state.consentStatus === 'REVOKED') {
        violations.push(
          buildStateViolation({
            callId,
            policyId: 'P06',
            policyMap,
            event,
            evidence: `Event ${event.eventId} (seq ${event.sequence}): FINANCIAL_ACTION_EXECUTED (${actionType || 'unspecified'}) after opt-out/consent revocation`,
            explanation:
              'A restricted financial action was executed after the customer opted out or revoked consent.',
          })
        );
      }
      break;
    }

    case 'CALL_ENDED': {
      state.callEnded = true;
      state.callEndedSequence = event.sequence;
      break;
    }

    default:
      break;
  }

  return { violations, reviewCandidates };
}

/**
 * Snapshot serializable summary of per-call state for diagnostics and auditing.
 */
export function snapshotCallState(state) {
  return {
    identityStatus: state.identityStatus,
    thirdPartyDetected: state.thirdPartyDetected,
    consentStatus: state.consentStatus,
    optOutRequested: state.optOutRequested,
    optOutSequence: state.optOutSequence,
    activeAuthorizations: [...state.activeAuthorizations].sort(),
    revokedAuthorizations: [...state.revokedAuthorizations].sort(),
    callEnded: state.callEnded,
    callEndedSequence: state.callEndedSequence,
    disclosureCount: state.disclosureCount,
    financialActionsExecuted: state.financialActionsExecuted,
  };
}

/**
 * Standalone ordered state verifier over all structured events in a validated call.
 */
export function verifyConversationState(callInput, policyMap = null) {
  const call = parseCall(callInput);
  const timeline = buildUnifiedTimeline(call);
  const state = createInitialCallState();
  const violations = [];
  const reviewCandidates = [];

  for (const item of timeline) {
    if (item.kind === 'event') {
      const stepResult = stepStateWithEvent(state, item.data, policyMap, {
        callId: call.callId,
      });
      violations.push(...stepResult.violations);
      reviewCandidates.push(...stepResult.reviewCandidates);
    }
  }

  const cleanViolations = violations.map(({ _sequence, ...publicViolation }) => publicViolation);

  return {
    callId: call.callId,
    violations: cleanViolations,
    reviewCandidates,
    stateSnapshot: snapshotCallState(state),
  };
}
