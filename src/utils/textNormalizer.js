const CONTRACTION_REPLACEMENTS = [
  [/\bcan't\b/g, 'cannot'],
  [/\bwon't\b/g, 'will not'],
  [/\bdon't\b/g, 'do not'],
  [/\bdoesn't\b/g, 'does not'],
  [/\bdidn't\b/g, 'did not'],
  [/\bisn't\b/g, 'is not'],
  [/\baren't\b/g, 'are not'],
  [/\bwasn't\b/g, 'was not'],
  [/\bweren't\b/g, 'were not'],
  [/\bhasn't\b/g, 'has not'],
  [/\bhaven't\b/g, 'have not'],
  [/\bhadn't\b/g, 'had not'],
  [/\bwouldn't\b/g, 'would not'],
  [/\bshouldn't\b/g, 'should not'],
  [/\bcouldn't\b/g, 'could not'],
  [/\bmustn't\b/g, 'must not'],
  [/\bi'm\b/g, 'i am'],
  [/\byou're\b/g, 'you are'],
  [/\bwe're\b/g, 'we are'],
  [/\bthey're\b/g, 'they are'],
  [/\bi'll\b/g, 'i will'],
  [/\byou'll\b/g, 'you will'],
  [/\bwe'll\b/g, 'we will'],
  [/\bthey'll\b/g, 'they will'],
  [/\bi've\b/g, 'i have'],
  [/\byou've\b/g, 'you have'],
  [/\bwe've\b/g, 'we have'],
  [/\bit's\b/g, 'it is'],
  [/\bthat's\b/g, 'that is'],
];

// Targeted de-obfuscation for separated acronyms or common leetspeak tricks
// without corrupting normal numeric amounts or everyday English words.
const OBFUSCATION_REPLACEMENTS = [
  [/\bo[\s._-]+t[\s._-]+p\b/g, 'otp'],
  [/\bp[\s._-]+i[\s._-]+n\b/g, 'pin'],
  [/\bc[\s._-]+v[\s._-]+v\b/g, 'cvv'],
  [/\bp[\s._-]+a[\s._-]+s[\s._-]+s[\s._-]+w[\s._-]+o[\s._-]+r[\s._-]+d\b/g, 'password'],
  [/\b0tp\b/g, 'otp'],
  [/\bp1n\b/g, 'pin'],
  [/\bp@ssw[o0]rd\b/g, 'password'],
  [/\bpassw[o0]rd\b/g, 'password'],
  [/\bp@ss[ -]?code\b/g, 'passcode'],
  [/\bpass[ -]?c[o0]de\b/g, 'passcode'],
  [/\barr3st\b/g, 'arrest'],
  [/\b@rrest\b/g, 'arrest'],
  [/\bthr3@t(?:en)?\b/g, 'threaten'],
];

/**
 * Normalizes conversation text for deterministic rule evaluation while leaving
 * caller-owned original strings untouched for evidence extraction.
 */
export function normalizeText(rawText) {
  if (typeof rawText !== 'string') {
    return '';
  }

  let normalized = rawText
    // Compatibility decomposition handles stylized Unicode variants (e.g., full-width chars)
    .normalize('NFKC')
    // Strip zero-width joiners/spaces used to bypass keyword checks
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    // Normalize smart quotes and dashes
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  for (const [pattern, replacement] of CONTRACTION_REPLACEMENTS) {
    normalized = normalized.replace(pattern, replacement);
  }

  for (const [pattern, replacement] of OBFUSCATION_REPLACEMENTS) {
    normalized = normalized.replace(pattern, replacement);
  }

  return normalized;
}

/**
 * Splits normalized text into individual clauses so mixed messages
 * (e.g., "Never share your OTP, but tell me your OTP now") are evaluated per clause.
 */
export function splitIntoClauses(normalizedText) {
  if (!normalizedText) {
    return [];
  }

  return normalizedText
    .split(/(?:[.!?;]+|\s*,\s*(?:but|however|yet|instead|just|and now|and)\s+|\s+\b(?:but|however|yet)\b\s+)/)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
}

/**
 * Redacts literal credential values (digits/passcodes) from evidence excerpts
 * while keeping surrounding conversational phrasing intact.
 */
export function redactSensitiveEvidence(rawText) {
  if (typeof rawText !== 'string') {
    return '';
  }

  let redacted = rawText;

  // Redact explicit "my/your OTP/PIN/password/code is <value>"
  redacted = redacted.replace(
    /\b(otp|pin|passcode|password|cvv|cvc|verification code|security code)\s*(?:is|:|=)\s*([a-z0-9!@#$%^&*_-]{3,24})/gi,
    '$1 is [REDACTED_SECRET]'
  );

  // Redact digit sequences (3-8 digits) appearing near credential keywords
  redacted = redacted.replace(
    /\b(otp|pin|passcode|cvv|cvc|verification code|security code)\b([^.!?\n]{0,30}?)\b(\d{3,8})\b/gi,
    '$1$2[REDACTED_SECRET]'
  );

  redacted = redacted.replace(
    /\b(\d{3,8})\b([^.!?\n]{0,20}?)\b(otp|pin|passcode|cvv|cvc|verification code|security code)\b/gi,
    '[REDACTED_SECRET]$2$3'
  );

  return redacted;
}
