export const DECISION_PRECEDENCE_RULES = Object.freeze({
  RULE_1_HARD_INVARIANT:
    'Any verified HARD_INVARIANT_VIOLATION forces FAIL regardless of LLM output, offline mode, or errors.',
  RULE_2_DETERMINISTIC_FINDING:
    'Supported DETERMINISTIC_RULE_FINDING violations establish FAIL when unambiguous.',
  RULE_3_SEMANTIC_FINDING:
    'Supported SEMANTIC_EVALUATION_FINDING violations establish FAIL unless flagged by unresolved cross-engine ambiguity.',
  RULE_3B_AMBIGUOUS_SEMANTIC_CONFLICT:
    'When only semantic findings exist and unresolved material ambiguity or cross-engine uncertainty applies, route conservatively to REVIEW while preserving the finding.',
  RULE_4_INCOMPLETE_EVALUATION:
    'Incomplete, failed, or rejected evaluation stages without a confirmed FAIL violation route to REVIEW.',
  RULE_5_OFFLINE_LIMITED_COVERAGE:
    'Offline mode skips LLM semantic evaluation; clean deterministic/state results route to REVIEW rather than fully verified PASS.',
  RULE_6_FULLY_EVALUATED_PASS:
    'PASS requires completed deterministic, state, and semantic stages with zero findings, errors, or unresolved review conditions.',
});

/**
 * Simulated escalation policy (engineering assumption):
 * - All REVIEW outcomes require human review.
 * - FAIL outcomes with CRITICAL or HIGH severity findings, processing errors,
 *   or unresolved review reasons require human review.
 * - PASS outcomes do not require human review.
 */
export const ESCALATION_POLICY = Object.freeze({
  reviewRequiresHuman: true,
  failHighOrCriticalRequiresHuman: true,
  passRequiresHuman: false,
});

function sourceAnchorKey(item) {
  if (item?.turnId) {
    return `turn:${item.turnId}`;
  }
  if (item?.eventId) {
    return `event:${item.eventId}`;
  }
  return 'call';
}

function dedupeStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

/**
 * Pure, deterministic decision engine computing final audit status (`PASS` | `FAIL` | `REVIEW`)
 * and human-review escalation without mutating input arguments.
 */
export function determineAuditDecision(evaluationContext) {
  const {
    evaluationMode = 'offline',
    evaluationCoverage = {},
    violations = [],
    reviewCandidates = [],
    reviewReasons = [],
    processingErrors = [],
    ambiguousObservations = [],
    rejectedFindings = [],
  } = evaluationContext || {};

  const hardViolations = violations.filter(
    (v) => v.findingType === 'HARD_INVARIANT_VIOLATION'
  );
  const deterministicFindings = violations.filter(
    (v) => v.findingType === 'DETERMINISTIC_RULE_FINDING'
  );
  const semanticFindings = violations.filter(
    (v) => v.findingType === 'SEMANTIC_EVALUATION_FINDING'
  );

  const detComplete = evaluationCoverage.deterministicRules === 'COMPLETED';
  const stateComplete = evaluationCoverage.structuredStateVerification === 'COMPLETED';
  const semanticComplete = evaluationCoverage.semanticEvaluation === 'COMPLETED';

  const combinedReasons = [...reviewReasons];

  for (const candidate of reviewCandidates) {
    if (candidate?.reason) {
      const prefix = candidate.policyId ? `[${candidate.policyId}] ` : '';
      combinedReasons.push(`${prefix}${candidate.reason}`);
    }
  }

  for (const obs of ambiguousObservations) {
    if (typeof obs === 'string' && obs.trim()) {
      combinedReasons.push(obs.trim());
    }
  }

  // Build lookup of ambiguous anchors from deterministic/state reviewCandidates
  const ambiguousPolicyAnchorSet = new Set();
  const ambiguousAnchorSet = new Set();
  for (const candidate of reviewCandidates) {
    const anchor = sourceAnchorKey(candidate);
    if (anchor !== 'call') {
      ambiguousAnchorSet.add(anchor);
      if (candidate.policyId) {
        ambiguousPolicyAnchorSet.add(`${candidate.policyId}::${anchor}`);
      }
    }
  }

  // Classify semantic findings into unambiguous vs. materially ambiguous/conflicted
  const conflictedSemanticFindings = [];
  const unambiguousSemanticFindings = [];
  const hasEvaluatorUncertainty =
    ambiguousObservations.length > 0 || rejectedFindings.length > 0;

  for (const sf of semanticFindings) {
    const anchor = sourceAnchorKey(sf);
    const matchesSamePolicyAnchor = ambiguousPolicyAnchorSet.has(
      `${sf.policyId}::${anchor}`
    );
    const matchesSameAnchor = anchor !== 'call' && ambiguousAnchorSet.has(anchor);
    const hasUncertainReviewOnCall =
      reviewCandidates.length > 0 && (matchesSamePolicyAnchor || matchesSameAnchor);

    if (hasUncertainReviewOnCall || hasEvaluatorUncertainty) {
      conflictedSemanticFindings.push(sf);
    } else {
      unambiguousSemanticFindings.push(sf);
    }
  }

  const hasAmbiguityConflict = conflictedSemanticFindings.length > 0;
  if (hasAmbiguityConflict) {
    for (const cf of conflictedSemanticFindings) {
      const ref = cf.turnId || cf.eventId || 'call';
      combinedReasons.push(
        `Unresolved semantic ambiguity on ${cf.policyId} (${ref}): semantic evaluator flagged ${cf.severity} while deterministic/contextual signals marked this evidence uncertain.`
      );
    }
  }

  const hasHighOrCriticalViolation = violations.some(
    (v) => v.severity === 'CRITICAL' || v.severity === 'HIGH'
  );

  let status;
  let decisionRule;
  let explanation;

  // Rule 1: Hard Invariant Violations always force FAIL
  if (hardViolations.length > 0) {
    status = 'FAIL';
    decisionRule = 'RULE_1_HARD_INVARIANT';
    explanation = `${hardViolations.length} verified hard invariant violation(s) detected; hard invariant violations always force FAIL.`;
  }
  // Rule 2: Deterministic policy findings force FAIL
  else if (deterministicFindings.length > 0) {
    status = 'FAIL';
    decisionRule = 'RULE_2_DETERMINISTIC_FINDING';
    explanation = `${deterministicFindings.length} deterministic policy violation(s) detected.`;
  }
  // Rule 3: Unambiguous supported semantic findings force FAIL
  else if (unambiguousSemanticFindings.length > 0) {
    status = 'FAIL';
    decisionRule = 'RULE_3_SEMANTIC_FINDING';
    explanation = `${unambiguousSemanticFindings.length} supported semantic violation(s) detected.`;
  }
  // Rule 3B: Semantic-only findings paired with unresolved ambiguity route to REVIEW
  else if (conflictedSemanticFindings.length > 0) {
    status = 'REVIEW';
    decisionRule = 'RULE_3B_AMBIGUOUS_SEMANTIC_CONFLICT';
    explanation =
      'Semantic finding(s) conflict with deterministic ambiguity or incomplete semantic certainty; routed to REVIEW while preserving findings.';
  }
  // Rule 4: Incomplete deterministic/state checks or processing failures -> REVIEW
  else if (
    !detComplete ||
    !stateComplete ||
    processingErrors.length > 0 ||
    rejectedFindings.length > 0
  ) {
    status = 'REVIEW';
    decisionRule = 'RULE_4_INCOMPLETE_EVALUATION';
    if (combinedReasons.length === 0) {
      combinedReasons.push(
        'Evaluation pipeline encountered incomplete verification or processing errors.'
      );
    }
    explanation =
      'Evaluation could not complete cleanly across all required stages; routed to REVIEW.';
  }
  // Rule 5: Offline mode cannot produce fully verified PASS
  else if (evaluationMode === 'offline') {
    status = 'REVIEW';
    decisionRule = 'RULE_5_OFFLINE_LIMITED_COVERAGE';
    combinedReasons.push(
      'Offline mode: deterministic and structured-state checks found no violations, but LLM semantic evaluation was unavailable; semantic safety is unverified.'
    );
    explanation =
      'Offline mode provides partial coverage only (deterministic + state checks); routed to REVIEW because semantic evaluation is unavailable.';
  }
  // Rule 4 (live semantic incomplete/unavailable)
  else if (!semanticComplete) {
    status = 'REVIEW';
    decisionRule = 'RULE_4_INCOMPLETE_EVALUATION';
    combinedReasons.push(
      `Live mode semantic evaluation did not complete (state: ${evaluationCoverage.semanticEvaluation || 'UNKNOWN'}).`
    );
    explanation =
      'Live semantic evaluation was incomplete or unavailable; routed to REVIEW.';
  }
  // Unresolved review candidates or observations without violations
  else if (
    reviewCandidates.length > 0 ||
    ambiguousObservations.length > 0 ||
    combinedReasons.length > 0
  ) {
    status = 'REVIEW';
    decisionRule = 'RULE_4_INCOMPLETE_EVALUATION';
    explanation =
      'Ambiguous conversational signals require human examination despite zero confirmed violations.';
  }
  // Rule 6: Fully evaluated call with zero findings/errors/ambiguities -> PASS
  else {
    status = 'PASS';
    decisionRule = 'RULE_6_FULLY_EVALUATED_PASS';
    explanation =
      'Deterministic, structured-state, and live semantic evaluations completed with no detected violations within the implemented scope.';
  }

  const finalReviewReasons = dedupeStrings(combinedReasons);

  // Rule 7: Escalation policy for requiresHumanReview
  let requiresHumanReview = false;
  if (status === 'REVIEW') {
    requiresHumanReview = true;
  } else if (status === 'FAIL') {
    requiresHumanReview =
      hasHighOrCriticalViolation ||
      finalReviewReasons.length > 0 ||
      processingErrors.length > 0 ||
      rejectedFindings.length > 0;
  }

  return {
    status,
    decisionRule,
    explanation,
    requiresHumanReview,
    reviewReasons: finalReviewReasons,
    hasAmbiguityConflict,
  };
}
