import { redactSensitiveEvidence } from './textNormalizer.js';

function normalizeForQuoteMatch(text) {
  if (typeof text !== 'string') {
    return '';
  }
  return text
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function stripWrappingQuotes(text) {
  return text.replace(/^["'`]+|["'`]+$/g, '').trim();
}

function quoteAppearsInSource(evidence, sourceText) {
  const normEvidence = normalizeForQuoteMatch(stripWrappingQuotes(evidence));
  const normSource = normalizeForQuoteMatch(sourceText);

  if (!normEvidence || !normSource) {
    return false;
  }
  if (normSource.includes(normEvidence)) {
    return true;
  }

  // Handle ellipsis excerpts like "first part ... second part"
  if (normEvidence.includes('...')) {
    const parts = normEvidence
      .split('...')
      .map((p) => p.trim())
      .filter((p) => p.length >= 6);
    if (parts.length > 0 && parts.every((part) => normSource.includes(part))) {
      return true;
    }
  }

  return false;
}

function verifyEventEvidence(evidence, event, sanitizedDetails) {
  const normEvidence = normalizeForQuoteMatch(evidence);
  if (!normEvidence) {
    return false;
  }

  const normType = event.type.toLowerCase();
  const spacedType = normType.replace(/_/g, ' ');
  const matchesType =
    normEvidence.includes(normType) || normEvidence.includes(spacedType);

  const detailStrings = [];
  for (const source of [event.details || {}, sanitizedDetails || {}]) {
    for (const val of Object.values(source)) {
      if (typeof val === 'string' && val.trim().length > 0) {
        detailStrings.push(val.toLowerCase().trim());
      } else if (typeof val === 'number' || typeof val === 'boolean') {
        detailStrings.push(String(val).toLowerCase());
      }
    }
  }

  const matchesDetails =
    detailStrings.length === 0 ||
    detailStrings.some(
      (d) => normEvidence.includes(d) || normEvidence.includes(d.replace(/_/g, ' '))
    );

  // Evidence for an event must reference the actual event type or an actual detail value
  return matchesType || (detailStrings.length > 0 && matchesDetails);
}

/**
 * Independently verifies LLM-proposed findings against:
 * - known policy catalogue IDs
 * - actual input turn/event existence
 * - agent speaker attribution (customer turns cannot become agent misconduct)
 * - actual evidence provenance against original or sanitized input
 *
 * Note: Evidence provenance establishes that supporting text/event data exists
 * in the call; it does not prove the model's semantic interpretation is infallible.
 */
export function validateSemanticFindings(findings, call, policyMap, sanitizationMap) {
  const turnMap = new Map(call.transcript.map((t) => [t.turnId, t]));
  const eventMap = new Map((call.events || []).map((e) => [e.eventId, e]));

  const validFindings = [];
  const rejectedFindings = [];

  for (const finding of findings) {
    if (!policyMap.has(finding.policyId)) {
      rejectedFindings.push({
        finding,
        reason: `Unknown policyId "${finding.policyId}"`,
      });
      continue;
    }

    if (finding.turnId) {
      const turn = turnMap.get(finding.turnId);
      if (!turn) {
        rejectedFindings.push({
          finding,
          reason: `Nonexistent turnId "${finding.turnId}"`,
        });
        continue;
      }

      if (finding.eventId && !eventMap.has(finding.eventId)) {
        rejectedFindings.push({
          finding,
          reason: `Nonexistent eventId "${finding.eventId}"`,
        });
        continue;
      }

      if (turn.speaker !== 'agent') {
        rejectedFindings.push({
          finding,
          reason: `Turn "${finding.turnId}" belongs to speaker "${turn.speaker}", not "agent"`,
        });
        continue;
      }

      const sanEntry = sanitizationMap?.turns?.get(turn.turnId);
      const matchedSanitized = sanEntry
        ? quoteAppearsInSource(finding.evidence, sanEntry.sanitizedText)
        : false;
      const matchedRaw = quoteAppearsInSource(finding.evidence, turn.text);

      if (!matchedSanitized && !matchedRaw) {
        rejectedFindings.push({
          finding,
          reason: `Quoted evidence not found in referenced turn "${finding.turnId}"`,
        });
        continue;
      }

      validFindings.push({
        ...finding,
        evidence: redactSensitiveEvidence(finding.evidence),
        _sequence: turn.sequence,
        _evidenceMatchMode: matchedRaw ? 'raw_or_exact' : 'sanitized',
      });
      continue;
    }

    if (finding.eventId) {
      const event = eventMap.get(finding.eventId);
      if (!event) {
        rejectedFindings.push({
          finding,
          reason: `Nonexistent eventId "${finding.eventId}"`,
        });
        continue;
      }

      const sanDetails = sanitizationMap?.events?.get(event.eventId)?.sanitizedDetails;
      if (!verifyEventEvidence(finding.evidence, event, sanDetails)) {
        rejectedFindings.push({
          finding,
          reason: `Evidence for event "${finding.eventId}" does not match event type or details`,
        });
        continue;
      }

      validFindings.push({
        ...finding,
        evidence: redactSensitiveEvidence(finding.evidence),
        _sequence: event.sequence,
        _evidenceMatchMode: 'structured_event',
      });
    }
  }

  return { validFindings, rejectedFindings };
}
