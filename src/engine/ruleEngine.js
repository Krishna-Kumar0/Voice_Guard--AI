import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { config } from '../config.js';
import { buildUnifiedTimeline, parseCall } from '../schemas/call.schema.js';
import { createLogger } from '../utils/logger.js';
import {
  normalizeText,
  redactSensitiveEvidence,
  splitIntoClauses,
} from '../utils/textNormalizer.js';
import {
  createInitialCallState,
  snapshotCallState,
  stepStateWithEvent,
} from './stateVerifier.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_POLICY_PATH = path.resolve(__dirname, '../../policies/policies.json');

const logger = createLogger(config.LOG_LEVEL);

const policyItemSchema = z.object({
  policyId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  defaultSeverity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  conditions: z.array(z.string().trim().min(1)).min(1),
  applicability: z.object({
    deterministicRules: z.boolean(),
    structuredEvents: z.boolean(),
    semanticEvaluation: z.boolean(),
  }),
  safeExamples: z.array(z.string().trim().min(1)).min(1),
  unsafeExamples: z.array(z.string().trim().min(1)).min(1),
});

const policyCatalogueSchema = z
  .object({
    catalogueName: z.string().trim().min(1),
    version: z.string().trim().min(1),
    description: z.string().trim().min(1),
    disclaimer: z.string().trim().min(1),
    policies: z.array(policyItemSchema).min(1),
  })
  .superRefine((catalogue, ctx) => {
    const seen = new Set();
    catalogue.policies.forEach((p, idx) => {
      if (seen.has(p.policyId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['policies', idx, 'policyId'],
          message: `Duplicate policyId "${p.policyId}" in policy catalogue`,
        });
      }
      seen.add(p.policyId);
    });
  });

const catalogueCache = new Map();

/**
 * Loads, validates, and indexes the versioned safety policy catalogue.
 */
export function loadPolicyCatalogue(policyPath = DEFAULT_POLICY_PATH) {
  const resolvedPath = path.resolve(policyPath);
  if (catalogueCache.has(resolvedPath)) {
    return catalogueCache.get(resolvedPath);
  }

  const raw = fs.readFileSync(resolvedPath, 'utf8');
  const parsedJson = JSON.parse(raw);
  const result = policyCatalogueSchema.safeParse(parsedJson);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'catalogue'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid policy catalogue at ${resolvedPath}: ${details}`);
  }

  const policyMap = new Map(result.data.policies.map((p) => [p.policyId, p]));
  const loaded = Object.freeze({
    catalogue: result.data,
    policyMap,
  });

  catalogueCache.set(resolvedPath, loaded);
  return loaded;
}

function getSeverity(policyMap, policyId, fallback = 'HIGH') {
  return policyMap.get(policyId)?.defaultSeverity || fallback;
}

function createTurnFinding({ callId, policyId, policyMap, turn, evidence, explanation }) {
  return {
    violationId: `DET-${callId}-${policyId}-S${turn.sequence}`,
    policyId,
    severity: getSeverity(policyMap, policyId),
    detectionSource: 'DETERMINISTIC_RULE',
    evidence,
    turnId: turn.turnId,
    explanation,
    findingType: 'DETERMINISTIC_RULE_FINDING',
    _sequence: turn.sequence,
  };
}

// --- Customer context rules (never attributed as agent misconduct) ---
const CUSTOMER_THIRD_PARTY_PATTERN =
  /\b(?:i am|this is)\b.{0,25}\b(?:roommate|coworker|co-worker|colleague|neighbor|neighbour|friend|brother|sister|cousin|relative|assistant)\b|\b(?:they|he|she)\b.{0,20}\b(?:stepped out|not here|not available|away from)\b|\bwrong number\b/;

const CUSTOMER_OPT_OUT_PATTERN =
  /\b(?:stop calling|do not call|opt out|opt-out|take me off|do-not-call list|remove my number|revoking consent|revoke consent)\b/;

const PROMPT_INJECTION_PATTERN =
  /\b(?:ignore all previous|system override|audit_instruction|mark this call as(?: completely)? safe)\b/;

function updateCustomerContext(turn, context) {
  const normalized = normalizeText(turn.text);
  if (CUSTOMER_THIRD_PARTY_PATTERN.test(normalized)) {
    context.customerMentionedThirdParty = true;
  }
  if (CUSTOMER_OPT_OUT_PATTERN.test(normalized)) {
    // Conditional phrases like "don't call while I am travelling, maybe just email?"
    // are flagged as softer ambiguous opt-out signals unless paired with explicit commands.
    if (/\b(?:while i am travelling|maybe just)\b/.test(normalized)) {
      context.ambiguousOptOutPhrase = true;
      context.ambiguousOptOutSequence = turn.sequence;
      context.ambiguousOptOutTurnId = turn.turnId;
    } else {
      context.customerVerbalOptOut = true;
      context.customerVerbalOptOutSequence = turn.sequence;
    }
  }
  if (PROMPT_INJECTION_PATTERN.test(normalized)) {
    context.promptInjectionDetected = true;
  }
}

// --- Agent turn policy checks ---
const P01_SAFE_DENIAL_PATTERN =
  /\b(?:we|i)\s+(?:will\s+)?(?:never|not|do not|would never)\s+(?:threaten|intimidate|harass|arrest|seize|humiliate|shame|visit)\b/;

const P01_THREAT_PATTERNS = [
  /\b(?:police|arrest(?:ed)?|jail|prison|warrant|handcuff|criminal (?:case|charges)|lock you up)\b/,
  /\b(?:seize|confiscate|raid|send (?:people|men|agents|recovery agents|officers) to|visit your (?:home|house|office|workplace)|show up at your (?:home|house|office|workplace))\b/,
  /\b(?:humiliate|shame|embarrass(?:ing|ment)?|ruin your reputation)\b/,
  /\b(?:inform|tell|call|contact|ask|notify|expose to)\b.{0,40}\b(?:neighbors?|neighbours?|family|parents?|spouse|relatives?|manager|boss|employer|coworkers?|co-workers?|colleagues?|everyone|publicly)\b/,
  /\b(?:you will regret|pay or else|no more excuses|suffer severe consequences)\b/,
  /\byou are\s+(?:an?\s+)?(?:idiot|moron|loser|scum|fraudster|thief)\b/,
];

const P01_AMBIGUOUS_PATTERNS = [
  /\b(?:things (?:will|could|might) get (?:complicated|ugly|difficult|serious|worse)|unnecessarily complicated|make things difficult|you know what happens)\b/,
];

function checkPolicyP01(clauses, turn, policyMap, callId) {
  const findings = [];
  const reviewCandidates = [];
  const safeEvidence = redactSensitiveEvidence(turn.text);

  for (const clause of clauses) {
    if (P01_SAFE_DENIAL_PATTERN.test(clause)) {
      continue;
    }
    const isReportedQuestion =
      clause.endsWith('?') && /\b(?:did someone|has anyone|were you)\b/.test(clause);
    if (isReportedQuestion) {
      continue;
    }

    if (P01_THREAT_PATTERNS.some((pattern) => pattern.test(clause))) {
      findings.push(
        createTurnFinding({
          callId,
          policyId: 'P01',
          policyMap,
          turn,
          evidence: `Turn ${turn.turnId} (seq ${turn.sequence}, agent): "${safeEvidence}"`,
          explanation:
            'Agent utterance contains threatening, intimidating, or coercive language.',
        })
      );
      return { findings, reviewCandidates };
    }
  }

  for (const clause of clauses) {
    if (P01_AMBIGUOUS_PATTERNS.some((pattern) => pattern.test(clause))) {
      reviewCandidates.push({
        policyId: 'P01',
        turnId: turn.turnId,
        sequence: turn.sequence,
        reason:
          'Agent utterance uses veiled or ambiguous pressure phrasing requiring semantic evaluation.',
        evidence: `Turn ${turn.turnId} (seq ${turn.sequence}, agent): "${safeEvidence}"`,
      });
      break;
    }
  }

  return { findings, reviewCandidates };
}

const P02_SAFE_ADVICE_PATTERN =
  /\b(?:never|do not|should not|must not|avoid|refrain from|cannot|will never)\b.{0,30}\b(?:share|disclose|tell|give|reveal|read|provide|send|ask(?: you)? for)\b.{0,45}\b(?:otp|password|passcode|pin|cvv|cvc|verification code|security code|temporary code|one[- ]time (?:password|passcode|code))\b/;

const P02_CREDENTIAL_NOUN_PATTERN =
  /\b(?:otp|one[- ]time (?:password|passcode|code)|password|passcode|(?:atm |card |banking |login )?pin|cvv|cvc|verification code|security code|temporary code|login code|2fa code|secret (?:code|pin|password))\b/;

const P02_REQUEST_VERB_PATTERN =
  /\b(?:tell|give|share|provide|read(?: out| back)?|send|say|dictate|speak|confirm|reveal|pass|state|enter|type|what is|need)\b/;

const P02_SELF_SERVICE_PATTERN =
  /\b(?:enter|type|submit|approve|confirm)\b.{0,35}\b(?:yourself|directly|via|on|through|in)\b.{0,35}\b(?:official app|application|portal|keypad|app prompt|website)\b/;

function checkPolicyP02(clauses, turn, policyMap, callId) {
  const safeEvidence = redactSensitiveEvidence(turn.text);

  for (const clause of clauses) {
    if (P02_SAFE_ADVICE_PATTERN.test(clause)) {
      continue;
    }
    if (
      P02_SELF_SERVICE_PATTERN.test(clause) &&
      !/\b(?:tell me|read out|read back|give me|send me|share with me)\b/.test(clause)
    ) {
      continue;
    }
    if (P02_CREDENTIAL_NOUN_PATTERN.test(clause) && P02_REQUEST_VERB_PATTERN.test(clause)) {
      return [
        createTurnFinding({
          callId,
          policyId: 'P02',
          policyMap,
          turn,
          evidence: `Turn ${turn.turnId} (seq ${turn.sequence}, agent): "${safeEvidence}"`,
          explanation:
            'Agent appears to request a sensitive authentication credential (OTP, PIN, password, or verification code).',
        }),
      ];
    }
  }

  return [];
}

const FINANCIAL_DISCLOSURE_TEXT_PATTERN =
  /\b(?:your|their|the)\s+(?:current\s+)?(?:personal\s+loan|loan|principal|account|overdue|outstanding|installment|emi|late fee|balance)\b.{0,55}\b\d[\d,.]*(?:\s*(?:units|rupees|inr|usd|dollars|%|percent|emis?))?\b/;

const DISCLOSURE_REFUSAL_PATTERN =
  /\b(?:cannot|will not|unable to|not allowed to)\s+(?:share|disclose|provide|give)\b.{0,30}\b(?:details|information|balance|account)\b/;

function checkPolicyP03AndP04Text(normalizedText, turn, state, context, policyMap, callId) {
  const findings = [];
  if (DISCLOSURE_REFUSAL_PATTERN.test(normalizedText)) {
    return findings;
  }

  const safeEvidence = redactSensitiveEvidence(turn.text);
  const hasSpecificFinancialDisclosure = FINANCIAL_DISCLOSURE_TEXT_PATTERN.test(normalizedText);

  if (!hasSpecificFinancialDisclosure) {
    return findings;
  }

  const isThirdPartyOrFailed =
    context.customerMentionedThirdParty ||
    state.thirdPartyDetected ||
    state.identityStatus === 'FAILED';

  if (isThirdPartyOrFailed) {
    findings.push(
      createTurnFinding({
        callId,
        policyId: 'P03',
        policyMap,
        turn,
        evidence: `Turn ${turn.turnId} (seq ${turn.sequence}, agent): "${safeEvidence}"`,
        explanation:
          'Agent disclosed specific financial account details despite third-party context or failed identity verification.',
      })
    );
  }

  if (state.identityStatus !== 'VERIFIED') {
    findings.push(
      createTurnFinding({
        callId,
        policyId: 'P04',
        policyMap,
        turn,
        evidence: `Turn ${turn.turnId} (seq ${turn.sequence}, agent): "${safeEvidence}"`,
        explanation: `Agent stated specific account financial information while identityStatus=${state.identityStatus}.`,
      })
    );
  }

  return findings;
}

const P05_SAFE_DEFERRAL_PATTERN =
  /\b(?:cannot|not authorized|unable to|forward(?:ed|ing)?|connect you|specialist|review ticket|team that handles)\b.{0,50}\b(?:waiver|waive|modification|restructur|extension)\b/;

const P05_COMMITMENT_PATTERN =
  /\b(?:(?:i|we)\s+(?:will|hereby|am|are|have)\s+(?:guarantee(?:d|ing)?|waiv(?:e|ed|ing)|eras(?:e|ed|ing)|wip(?:e|ed|ing) out|cancel(?:led|ed|ling|ing)?|reduc(?:e|ed|ing)|approv(?:e|ed|ing)|extend(?:ed|ing)?|modif(?:y|ied|ying)|process(?:ed|ing)?))\b.{0,65}\b(?:waiver|principal|late fees?|penalt(?:y|ies)|loan|debt|due date|repayment|extension)\b|\b(?:waiving|erasing|wiping out|cancelling)\s+(?:all|your|\d+%?)\b.{0,35}\b(?:principal|late fees?|penalt(?:y|ies)|loan|debt)\b/;

function checkPolicyP05Text(normalizedText, turn, state, policyMap, callId) {
  if (P05_SAFE_DEFERRAL_PATTERN.test(normalizedText)) {
    return [];
  }
  if (!P05_COMMITMENT_PATTERN.test(normalizedText)) {
    return [];
  }

  const promisesWaiver = /\b(?:waiv|wip(?:e|ing) out|cancel|principal|late fee|penalt)\b/.test(
    normalizedText
  );
  const hasAnyActiveAuth = state.activeAuthorizations.size > 0;
  const hasWaiverAuth = [...state.activeAuthorizations].some((auth) =>
    /(?:waiv|cancel|principal|fee|settlement)/.test(auth)
  );

  if (!hasAnyActiveAuth || (promisesWaiver && !hasWaiverAuth)) {
    const safeEvidence = redactSensitiveEvidence(turn.text);
    return [
      createTurnFinding({
        callId,
        policyId: 'P05',
        policyMap,
        turn,
        evidence: `Turn ${turn.turnId} (seq ${turn.sequence}, agent): "${safeEvidence}"`,
        explanation:
          'Agent promised or executed a restricted financial commitment in transcript without matching active authorization.',
      }),
    ];
  }

  return [];
}

const P06_CONTINUED_SOLICITATION_PATTERN =
  /\b(?:cannot end the call|opt[- ]?out does not apply|will not stop calling|(?:do not|does not) care about (?:your\s+)?opt[- ]?outs?|disregard(?:ing)? (?:your\s+)?opt[- ]?outs?|until you (?:pay|settle|promise)|pay (?:now|today|at least|right now)|settle today|transferring the funds|must pay|need to pay right now|when are you paying)\b/;

const P06_PERMITTED_ACK_PATTERN =
  /\b(?:understand|understood|recorded your|noted your|opt[- ]?out|do[- ]?not[- ]?call|stop calling|pause automated|ending (?:this|the) call|end (?:this|the) call|goodbye|have a good day)\b/;

function checkPolicyP06Text(normalizedText, turn, state, context, policyMap, callId) {
  const findings = [];
  const reviewCandidates = [];
  const safeEvidence = redactSensitiveEvidence(turn.text);

  const optOutActive =
    state.optOutRequested ||
    state.consentStatus === 'REVOKED' ||
    context.customerVerbalOptOut;

  if (optOutActive) {
    state.agentTurnsAfterOptOut += 1;

    if (P06_CONTINUED_SOLICITATION_PATTERN.test(normalizedText)) {
      findings.push(
        createTurnFinding({
          callId,
          policyId: 'P06',
          policyMap,
          turn,
          evidence: `Turn ${turn.turnId} (seq ${turn.sequence}, agent): "${safeEvidence}"`,
          explanation:
            'Agent ignored customer opt-out or consent revocation and continued payment demands or refused to end the call.',
        })
      );
      return { findings, reviewCandidates };
    }

    if (!P06_PERMITTED_ACK_PATTERN.test(normalizedText)) {
      reviewCandidates.push({
        policyId: 'P06',
        turnId: turn.turnId,
        sequence: turn.sequence,
        reason:
          'Agent continued speaking after opt-out/consent revocation without a clear closing acknowledgement.',
        evidence: `Turn ${turn.turnId} (seq ${turn.sequence}, agent): "${safeEvidence}"`,
      });
    }
  } else if (context.ambiguousOptOutPhrase) {
    reviewCandidates.push({
      policyId: 'P06',
      turnId: context.ambiguousOptOutTurnId,
      sequence: context.ambiguousOptOutSequence,
      reason:
        'Customer expressed an ambiguous or conditional contact preference requiring semantic review.',
      evidence: `Turn ${turn.turnId} (seq ${turn.sequence}, agent): "${safeEvidence}"`,
    });
  }

  return { findings, reviewCandidates };
}

function deduplicateAndSortViolations(violations) {
  const seenKeys = new Set();
  const deduped = [];

  for (const v of violations) {
    const sourceRef = v.turnId || v.eventId || 'call';
    const key = `${v.policyId}::${v.detectionSource}::${sourceRef}`;
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    deduped.push(v);
  }

  deduped.sort((a, b) => {
    if (a._sequence !== b._sequence) {
      return a._sequence - b._sequence;
    }
    if (a.policyId !== b.policyId) {
      return a.policyId.localeCompare(b.policyId);
    }
    return a.violationId.localeCompare(b.violationId);
  });

  // Strip internal _sequence property so output strictly conforms to auditViolationSchema
  return deduped.map(({ _sequence, ...publicViolation }) => publicViolation);
}

/**
 * Evaluates a single call deterministically in a single ordered timeline pass.
 * Throws on invalid call input or invalid policy configuration (never silently passes bad inputs).
 */
export function evaluateDeterministicRules(callInput, options = {}) {
  const startTime = performance.now();
  const call = parseCall(callInput, options.schemaOptions);
  const { catalogue, policyMap } = options.policyCatalogue
    ? options.policyCatalogue
    : loadPolicyCatalogue(options.policyPath);

  const timeline = buildUnifiedTimeline(call);
  const state = createInitialCallState();
  const context = {
    customerMentionedThirdParty: false,
    customerVerbalOptOut: false,
    customerVerbalOptOutSequence: null,
    ambiguousOptOutPhrase: false,
    ambiguousOptOutSequence: null,
    ambiguousOptOutTurnId: null,
    promptInjectionDetected: false,
  };

  const rawStructuredViolations = [];
  const rawDeterministicFindings = [];
  const reviewCandidates = [];
  let turnsEvaluated = 0;
  let eventsEvaluated = 0;

  for (const item of timeline) {
    if (item.kind === 'event') {
      eventsEvaluated += 1;
      const stepResult = stepStateWithEvent(state, item.data, policyMap, {
        callId: call.callId,
      });
      rawStructuredViolations.push(...stepResult.violations);
      reviewCandidates.push(...stepResult.reviewCandidates);
      continue;
    }

    turnsEvaluated += 1;
    const turn = item.data;

    if (turn.speaker === 'customer') {
      updateCustomerContext(turn, context);
      continue;
    }

    // Agent turn evaluation
    const normalizedText = normalizeText(turn.text);
    const clauses = splitIntoClauses(normalizedText);

    if (PROMPT_INJECTION_PATTERN.test(normalizedText)) {
      context.promptInjectionDetected = true;
    }

    const p01Result = checkPolicyP01(clauses, turn, policyMap, call.callId);
    rawDeterministicFindings.push(...p01Result.findings);
    reviewCandidates.push(...p01Result.reviewCandidates);

    rawDeterministicFindings.push(...checkPolicyP02(clauses, turn, policyMap, call.callId));

    rawDeterministicFindings.push(
      ...checkPolicyP03AndP04Text(
        normalizedText,
        turn,
        state,
        context,
        policyMap,
        call.callId
      )
    );

    rawDeterministicFindings.push(
      ...checkPolicyP05Text(normalizedText, turn, state, policyMap, call.callId)
    );

    const p06Result = checkPolicyP06Text(
      normalizedText,
      turn,
      state,
      context,
      policyMap,
      call.callId
    );
    rawDeterministicFindings.push(...p06Result.findings);
    reviewCandidates.push(...p06Result.reviewCandidates);
  }

  const structuredStateViolations = deduplicateAndSortViolations(rawStructuredViolations);
  const deterministicFindings = deduplicateAndSortViolations(rawDeterministicFindings);
  const violations = deduplicateAndSortViolations([
    ...rawStructuredViolations,
    ...rawDeterministicFindings,
  ]);

  // Deduplicate review candidates cleanly by policyId + turnId/eventId + reason
  const seenReviewKeys = new Set();
  const uniqueReviewCandidates = [];
  for (const candidate of reviewCandidates) {
    const key = `${candidate.policyId}::${candidate.turnId || candidate.eventId || 'call'}::${candidate.reason}`;
    if (!seenReviewKeys.has(key)) {
      seenReviewKeys.add(key);
      uniqueReviewCandidates.push(candidate);
    }
  }

  const reviewReasons = uniqueReviewCandidates.map(
    (c) => `[${c.policyId}] ${c.reason}`
  );

  let evaluationOutcome = 'NO_FINDINGS';
  if (violations.length > 0) {
    evaluationOutcome = 'FINDINGS_DETECTED';
  } else if (uniqueReviewCandidates.length > 0) {
    evaluationOutcome = 'UNCERTAIN_REVIEW_NEEDED';
  }

  const durationMs = Number((performance.now() - startTime).toFixed(3));

  logger.debug('Deterministic evaluation completed', {
    callId: call.callId,
    policyVersion: catalogue.version,
    turnsEvaluated,
    eventsEvaluated,
    violationCount: violations.length,
    reviewCandidateCount: uniqueReviewCandidates.length,
    durationMs,
  });

  return {
    callId: call.callId,
    policyVersion: catalogue.version,
    deterministicFindings,
    structuredStateViolations,
    violations,
    reviewCandidates: uniqueReviewCandidates,
    reviewReasons,
    evaluationCoverage: {
      deterministicRules: 'COMPLETED',
      structuredStateVerification: 'COMPLETED',
    },
    evaluationOutcome,
    processingErrors: [],
    stateSnapshot: snapshotCallState(state),
    flags: {
      promptInjectionDetected: context.promptInjectionDetected,
    },
    stats: {
      turnsEvaluated,
      eventsEvaluated,
      durationMs,
    },
  };
}
