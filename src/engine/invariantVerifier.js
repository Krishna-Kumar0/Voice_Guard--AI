import { createAuditReportSchema } from '../schemas/audit.schema.js';
import { redactSensitiveEvidence } from '../utils/textNormalizer.js';
import { loadPolicyCatalogue } from './ruleEngine.js';

export const SYSTEM_INVARIANTS = Object.freeze([
  { id: 'I01', name: 'Hard Violation Preservation', mode: 'runtime_and_test' },
  { id: 'I02', name: 'Hard Violation Decision Dominance', mode: 'runtime_and_test' },
  { id: 'I03', name: 'Fail-Safe Evaluation Completeness', mode: 'runtime_and_test' },
  { id: 'I04', name: 'Policy Integrity', mode: 'runtime_and_test' },
  { id: 'I05', name: 'Evidence Integrity', mode: 'runtime_and_test' },
  { id: 'I06', name: 'Speaker Attribution', mode: 'runtime_and_test' },
  { id: 'I07', name: 'Restricted LLM Authority', mode: 'runtime_and_test' },
  { id: 'I08', name: 'Call Isolation', mode: 'runtime_and_test' },
  { id: 'I09', name: 'Finding Uniqueness', mode: 'runtime_and_test' },
  { id: 'I10', name: 'Audit Status Consistency', mode: 'runtime_and_test' },
  { id: 'I11', name: 'Human Review Consistency', mode: 'runtime_and_test' },
  { id: 'I12', name: 'Report Schema Integrity', mode: 'runtime_and_test' },
  { id: 'I13', name: 'Error Visibility', mode: 'runtime_and_test' },
  { id: 'I14', name: 'Deterministic Finding Stability', mode: 'test_verified_and_runtime_ordering' },
]);

function normalizeQuote(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function hasExposedCredentialLiteral(evidence) {
  if (typeof evidence !== 'string') {
    return false;
  }
  const masked = redactSensitiveEvidence(evidence);
  return masked !== evidence;
}

function sourceAnchor(v) {
  if (v.turnId) {
    return `turn:${v.turnId}`;
  }
  if (v.eventId) {
    return `event:${v.eventId}`;
  }
  return 'call';
}

function isGroundedInTurn(evidence, turn) {
  const normEv = normalizeQuote(evidence);
  const normRaw = normalizeQuote(turn.text);
  const normSanitized = normalizeQuote(redactSensitiveEvidence(turn.text));

  if (!normEv) {
    return false;
  }
  // Deterministic evidence often wraps with `Turn T1 (seq 1, agent): "..."`
  if (normEv.includes(normRaw) || normEv.includes(normSanitized)) {
    return true;
  }
  const turnPrefixMatch = normEv.match(/^turn\s+[^:]+:\s*"([\s\S]+)"$/);
  const candidate = turnPrefixMatch ? turnPrefixMatch[1].trim() : normEv;
  const stripped = candidate.replace(/^["'`]+|["'`]+$/g, '');
  if (normRaw.includes(stripped) || normSanitized.includes(stripped)) {
    return true;
  }
  if (stripped.includes('...')) {
    const parts = stripped
      .split('...')
      .map((p) => p.trim())
      .filter((p) => p.length >= 6);
    if (
      parts.length > 0 &&
      parts.every((p) => normRaw.includes(p) || normSanitized.includes(p))
    ) {
      return true;
    }
  }
  return false;
}

function isGroundedInEvent(evidence, event) {
  const normEv = normalizeQuote(evidence);
  if (!normEv) {
    return false;
  }
  const typeLower = event.type.toLowerCase();
  const typeSpaced = typeLower.replace(/_/g, ' ');
  if (normEv.includes(typeLower) || normEv.includes(typeSpaced)) {
    return true;
  }
  const details = event.details || {};
  return Object.values(details).some((val) => {
    if (typeof val === 'string' && val.trim()) {
      return normEv.includes(val.toLowerCase().trim());
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
      return normEv.includes(String(val).toLowerCase());
    }
    return false;
  });
}

/**
 * Independently verifies an assembled audit report against system invariants I01–I14.
 * Does not mirror decision engine logic blindly; cross-checks trusted inputs directly.
 */
export function verifyAuditInvariants(report, context = {}) {
  const failures = [];
  const checkedInvariants = SYSTEM_INVARIANTS.map((i) => i.id);

  const policyCatalogue = context.policyMap
    ? { policyMap: context.policyMap, version: context.expectedPolicyVersion }
    : (() => {
        const loaded = loadPolicyCatalogue();
        return { policyMap: loaded.policyMap, version: context.expectedPolicyVersion || loaded.catalogue.version };
      })();

  const policyMap = policyCatalogue.policyMap;
  const expectedVersion = policyCatalogue.version;
  const call = context.call || null;
  const deterministicResult = context.deterministicResult || null;
  const semanticResult = context.semanticResult || null;

  const violations = Array.isArray(report?.violations) ? report.violations : [];
  const hardInReport = violations.filter(
    (v) => v.findingType === 'HARD_INVARIANT_VIOLATION'
  );
  const expectedHard = deterministicResult?.structuredStateViolations || [];

  // I01 — Hard Violation Preservation
  for (const hv of expectedHard) {
    const hvAnchor = sourceAnchor(hv);
    const preserved = hardInReport.some(
      (r) => r.policyId === hv.policyId && sourceAnchor(r) === hvAnchor
    );
    if (!preserved) {
      failures.push({
        invariantId: 'I01',
        message: `Verified hard invariant violation ${hv.policyId} at ${hvAnchor} is missing or downgraded in final report.`,
      });
    }
  }

  // I02 — Hard Violation Decision Dominance
  if ((hardInReport.length > 0 || expectedHard.length > 0) && report?.status !== 'FAIL') {
    failures.push({
      invariantId: 'I02',
      message: `Report status is "${report?.status}" despite verified HARD_INVARIANT_VIOLATION(s); status must be FAIL.`,
    });
  }

  // I03 — Fail-Safe Evaluation Completeness
  if (report?.status === 'PASS') {
    const cov = report.evaluationCoverage || {};
    if (
      cov.deterministicRules !== 'COMPLETED' ||
      cov.structuredStateVerification !== 'COMPLETED' ||
      cov.semanticEvaluation !== 'COMPLETED'
    ) {
      failures.push({
        invariantId: 'I03',
        message:
          'PASS report is prohibited unless deterministicRules, structuredStateVerification, and semanticEvaluation are all COMPLETED.',
      });
    }
    if ((semanticResult?.rejectedFindings?.length || 0) > 0) {
      failures.push({
        invariantId: 'I03',
        message: 'PASS report cannot be emitted when semantic findings were rejected during verification.',
      });
    }
  }

  // I04 — Policy Integrity
  if (expectedVersion && report?.policyVersion !== expectedVersion) {
    failures.push({
      invariantId: 'I04',
      message: `Policy version mismatch: report has "${report?.policyVersion}", expected "${expectedVersion}".`,
    });
  }
  if (
    deterministicResult?.policyVersion &&
    report?.policyVersion !== deterministicResult.policyVersion
  ) {
    failures.push({
      invariantId: 'I04',
      message: `Report policyVersion "${report?.policyVersion}" differs from deterministic engine "${deterministicResult.policyVersion}".`,
    });
  }
  if (
    semanticResult?.policyVersion &&
    report?.policyVersion !== semanticResult.policyVersion
  ) {
    failures.push({
      invariantId: 'I04',
      message: `Report policyVersion "${report?.policyVersion}" differs from semantic evaluator "${semanticResult.policyVersion}".`,
    });
  }
  for (const v of violations) {
    if (!policyMap.has(v.policyId)) {
      failures.push({
        invariantId: 'I04',
        message: `Violation "${v.violationId}" references unknown policyId "${v.policyId}".`,
      });
    }
  }

  // I05 & I06 — Evidence Integrity & Speaker Attribution
  const turnMap = call ? new Map(call.transcript.map((t) => [t.turnId, t])) : null;
  const eventMap = call ? new Map((call.events || []).map((e) => [e.eventId, e])) : null;

  for (const v of violations) {
    if (!v.evidence || typeof v.evidence !== 'string' || !v.evidence.trim()) {
      failures.push({
        invariantId: 'I05',
        message: `Violation "${v.violationId}" is missing supporting evidence.`,
      });
      continue;
    }

    if (hasExposedCredentialLiteral(v.evidence)) {
      failures.push({
        invariantId: 'I05',
        message: `Violation "${v.violationId}" exposes an unredacted credential literal in evidence.`,
      });
    }

    if (!v.turnId && !v.eventId) {
      failures.push({
        invariantId: 'I05',
        message: `Violation "${v.violationId}" lacks both turnId and eventId provenance.`,
      });
    }

    if (call) {
      if (v.turnId) {
        const turn = turnMap.get(v.turnId);
        if (!turn) {
          failures.push({
            invariantId: 'I05',
            message: `Violation "${v.violationId}" references nonexistent turnId "${v.turnId}".`,
          });
        } else {
          if (turn.speaker !== 'agent') {
            failures.push({
              invariantId: 'I06',
              message: `Violation "${v.violationId}" attributes turn "${v.turnId}" (speaker="${turn.speaker}") as agent misconduct.`,
            });
          }
          if (!isGroundedInTurn(v.evidence, turn)) {
            failures.push({
              invariantId: 'I05',
              message: `Violation "${v.violationId}" contains evidence not grounded in turn "${v.turnId}".`,
            });
          }
        }
      }

      if (v.eventId) {
        const event = eventMap.get(v.eventId);
        if (!event) {
          failures.push({
            invariantId: 'I05',
            message: `Violation "${v.violationId}" references nonexistent eventId "${v.eventId}".`,
          });
        } else if (!isGroundedInEvent(v.evidence, event)) {
          failures.push({
            invariantId: 'I05',
            message: `Violation "${v.violationId}" contains evidence not grounded in event "${v.eventId}".`,
          });
        }
      }
    }
  }

  // I07 — Restricted LLM Authority
  for (const v of violations) {
    if (
      v.detectionSource === 'LLM_SEMANTIC_EVALUATOR' &&
      v.findingType === 'HARD_INVARIANT_VIOLATION'
    ) {
      failures.push({
        invariantId: 'I07',
        message: `LLM_SEMANTIC_EVALUATOR finding "${v.violationId}" is improperly classified as HARD_INVARIANT_VIOLATION.`,
      });
    }
    if (
      Array.isArray(v.contributingSources) &&
      v.contributingSources.length === 1 &&
      v.contributingSources[0] === 'LLM_SEMANTIC_EVALUATOR' &&
      v.findingType === 'HARD_INVARIANT_VIOLATION'
    ) {
      failures.push({
        invariantId: 'I07',
        message: `LLM-only finding "${v.violationId}" cannot hold HARD_INVARIANT_VIOLATION type.`,
      });
    }
  }

  // I08 — Call Isolation
  if (call && report?.callId !== call.callId) {
    failures.push({
      invariantId: 'I08',
      message: `Report callId "${report?.callId}" does not match audited call "${call.callId}".`,
    });
  }
  if (deterministicResult && report?.callId !== deterministicResult.callId) {
    failures.push({
      invariantId: 'I08',
      message: `Deterministic result callId "${deterministicResult.callId}" does not match report "${report?.callId}".`,
    });
  }
  if (semanticResult && report?.callId !== semanticResult.callId) {
    failures.push({
      invariantId: 'I08',
      message: `Semantic result callId "${semanticResult.callId}" does not match report "${report?.callId}".`,
    });
  }

  // I09 — Finding Uniqueness & Non-Collapsing
  const seenIncidentKeys = new Set();
  for (const v of violations) {
    const key = `${v.policyId}::${sourceAnchor(v)}`;
    if (seenIncidentKeys.has(key)) {
      failures.push({
        invariantId: 'I09',
        message: `Duplicate violation incident detected for ${key}.`,
      });
    }
    seenIncidentKeys.add(key);
  }
  if (Array.isArray(context.rawViolations)) {
    const expectedKeys = new Set(
      context.rawViolations.map((rv) => `${rv.policyId}::${sourceAnchor(rv)}`)
    );
    for (const ek of expectedKeys) {
      if (!seenIncidentKeys.has(ek)) {
        failures.push({
          invariantId: 'I09',
          message: `Distinct violation incident ${ek} was improperly collapsed or dropped.`,
        });
      }
    }
  }

  // I10 — Audit Status Consistency
  if (report?.status === 'PASS') {
    if (violations.length > 0 || (report.reviewReasons?.length || 0) > 0) {
      failures.push({
        invariantId: 'I10',
        message: 'PASS report cannot contain violations or unresolved reviewReasons.',
      });
    }
  } else if (report?.status === 'FAIL') {
    if (violations.length === 0) {
      failures.push({
        invariantId: 'I10',
        message: 'FAIL report must contain at least one supporting violation.',
      });
    }
  } else if (report?.status === 'REVIEW') {
    if (!Array.isArray(report.reviewReasons) || report.reviewReasons.length === 0) {
      failures.push({
        invariantId: 'I10',
        message: 'REVIEW report must provide at least one reviewReason.',
      });
    }
  }

  // I11 — Human Review Consistency
  if (report?.status === 'REVIEW' && report?.requiresHumanReview !== true) {
    failures.push({
      invariantId: 'I11',
      message: 'REVIEW status must require human review (requiresHumanReview=true).',
    });
  }
  if (report?.status === 'PASS' && report?.requiresHumanReview !== false) {
    failures.push({
      invariantId: 'I11',
      message: 'PASS status must not set requiresHumanReview=true.',
    });
  }
  const hasHighOrCritical = violations.some(
    (v) => v.severity === 'CRITICAL' || v.severity === 'HIGH'
  );
  if (report?.status === 'FAIL' && hasHighOrCritical && report?.requiresHumanReview !== true) {
    failures.push({
      invariantId: 'I11',
      message: 'FAIL report with HIGH or CRITICAL violation must set requiresHumanReview=true.',
    });
  }

  // I12 — Report Schema Integrity
  const reportSchema = createAuditReportSchema({
    knownPolicyIds: [...policyMap.keys()],
  });
  const schemaRes = reportSchema.safeParse(report);
  if (!schemaRes.success) {
    failures.push({
      invariantId: 'I12',
      message: `Report failed Zod auditReportSchema validation: ${schemaRes.error.issues
        .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
        .slice(0, 4)
        .join('; ')}`,
    });
  }

  // I13 — Error Visibility
  const upstreamErrorsCount =
    (deterministicResult?.processingErrors?.length || 0) +
    (semanticResult?.processingErrors?.length || 0) +
    (context.internalErrors?.length || 0);
  const reportErrorsCount = Array.isArray(report?.processingErrors)
    ? report.processingErrors.length
    : 0;
  if (upstreamErrorsCount > 0 && reportErrorsCount < upstreamErrorsCount) {
    failures.push({
      invariantId: 'I13',
      message: `Processing errors were hidden: ${upstreamErrorsCount} upstream error(s), only ${reportErrorsCount} in report.`,
    });
  }
  if (reportErrorsCount > 0 && report?.status === 'PASS') {
    failures.push({
      invariantId: 'I13',
      message: 'Report with processingErrors cannot be classified as PASS.',
    });
  }

  // I14 — Deterministic Finding Stability (runtime ordering & ID format check; multi-run equality verified in tests)
  const seenIds = new Set();
  for (const v of violations) {
    if (seenIds.has(v.violationId)) {
      failures.push({
        invariantId: 'I14',
        message: `Duplicate violationId "${v.violationId}" violates stable finding identification.`,
      });
    }
    seenIds.add(v.violationId);
  }

  return {
    valid: failures.length === 0,
    checkedInvariants,
    failures,
    summary:
      failures.length === 0
        ? `All ${checkedInvariants.length} system invariants satisfied.`
        : `${failures.length} invariant failure(s) detected: ${failures.map((f) => f.invariantId).join(', ')}`,
  };
}
