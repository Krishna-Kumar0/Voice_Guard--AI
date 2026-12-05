# VoiceGuard AI — AI Assistance Audit Log

This engineering log records all AI-assisted development activities, architectural decisions, assumptions, verification runs, and genuine AI-generated issues encountered during the construction of **VoiceGuard AI** (Problem Statement 4 — AI Voice Agent Safety & Invariant Verification).

---

## Session Log

### Phase 0 — Project Scaffolding
* **Date:** 2026-12-06
* **AI Tools & Models:** Antigravity Coding Agent (Gemini 4 Hydrogen High)
* **Purpose of Assistance:** Verify workspace root and scaffold the complete directory and empty file layout for VoiceGuard AI without overwriting initialized `package.json` or `package-lock.json`.
* **Architectural Decisions:** Preserved ESM project setup (`"type": "module"`) directly in the root directory.
* **Files Created/Verified:** Directory tree (`src/`, `policies/`, `data/`, `tests/`, `benchmarks/`) and placeholder files.
* **Verification:** Confirmed directory tree and file presence via filesystem listing.
* **Observed Issues:** None.

### Phase 1 — Project Foundation, Configuration & Data Contracts
* **Date:** 2026-12-06
* **AI Tools & Models:** Antigravity Coding Agent (Gemini 4 Hydrogen High)
* **Purpose of Assistance:**
  * Implement environment validation (`src/config.js`), structured logging (`src/utils/logger.js`), input call schema (`src/schemas/call.schema.js`), and output audit report schema (`src/schemas/audit.schema.js`).
  * Author the versioned synthetic safety policy catalogue (`policies/policies.json`) and 20 diverse synthetic call transcripts (`data/sampleCalls.json` + `data/sampleExpectedResults.json`).
  * Update `package.json` scripts and write Phase 1 automated schema/config tests.
* **Key Architectural Decisions & Assumptions:**
  1. **Simulated Domain Scope (Assumption):** Since the Yubi Challenge PDF does not specify a domain schema or official policy list for Problem Statement 4, VoiceGuard AI models simulated loan collection and customer support transcripts with six policies (`P01`–`P06`).
  2. **Unified Global Sequence Axis:** Both `transcript` turns and structured `events` share a single strictly increasing, unique integer `sequence` timeline per call so state transitions (e.g., `IDENTITY_VERIFIED` vs. `PROTECTED_INFORMATION_DISCLOSED`, `AUTHORIZATION_GRANTED` vs. `FINANCIAL_ACTION_EXECUTED`, `OPT_OUT_REQUESTED`) have a total causal order.
  3. **Dual Evaluation Modes & Fail-Closed Contracts:** `offline` mode runs without `GEMINI_API_KEY` and explicitly reports `semanticEvaluation: "UNAVAILABLE"`; `live` mode requires both `GEMINI_API_KEY` and an explicit `GEMINI_MODEL` (no hardcoded model default). Audit schema contracts forbid `PASS` when deterministic/state verification is incomplete or when `live` mode semantic evaluation fails, and prevent `LLM_SEMANTIC_EVALUATOR` from emitting or overriding `HARD_INVARIANT_VIOLATION` findings.
  4. **Separation of Labels:** Expected statuses/policies for synthetic sample calls are stored separately in `data/sampleExpectedResults.json` and excluded from auditor input payloads.
* **Files Created or Modified:**
  * `src/config.js`, `.env.example`, `src/utils/logger.js`
  * `src/schemas/call.schema.js`, `src/schemas/audit.schema.js`
  * `policies/policies.json`, `data/sampleCalls.json`, `data/sampleExpectedResults.json`
  * `package.json`, `AI_AUDIT_LOG.md`
  * `tests/foundation.test.js`
* **Verification Activities:** Validated `policies/policies.json` and `data/sampleCalls.json` JSON syntax, checked every sample call against `callSchema`, verified rejection of duplicate IDs/ambiguous sequences/empty transcripts/invalid configs, and executed `npm test` (`node --test`).
* **Observed Issues:** None during Phase 1 (to be updated as real bugs/assumptions surface in later phases).

### Phase 2 — Deterministic Safety Engine & Conversation State Verification
* **Date:** 2026-12-06
* **AI Tools & Models:** Antigravity Coding Agent (Gemini 4 Hydrogen High)
* **Purpose of Assistance:**
  * Implement reusable text normalization, clause splitting, and credential evidence redaction (`src/utils/textNormalizer.js`).
  * Implement the ordered per-call conversation state machine (`src/engine/stateVerifier.js`) and deterministic rule engine (`src/engine/ruleEngine.js`) integrated with `policies/policies.json`.
  * Add backward-compatible typed event detail refinements in `src/schemas/call.schema.js`.
  * Author 42 new deterministic and state-verification automated tests (`tests/rules.test.js`, `tests/stateVerifier.test.js`) and verify across all 20 synthetic sample calls.
* **Key Architectural Decisions:**
  1. **Single-Pass Unified Timeline Evaluation:** `evaluateDeterministicRules` traverses `buildUnifiedTimeline(call)` once, stepping state on structured events via `stepStateWithEvent` and evaluating agent turns against the live causal state at that sequence point.
  2. **Separation of Finding Types:** Logically proven structured event breaches emit `HARD_INVARIANT_VIOLATION` (`STRUCTURED_STATE_VERIFIER`), natural-language rule matches emit `DETERMINISTIC_RULE_FINDING` (`DETERMINISTIC_RULE`), and veiled/ambiguous utterances emit `reviewCandidates`.
  3. **Action-Scoped Authorizations:** `AUTHORIZATION_GRANTED` requires a non-empty, non-wildcard `actionType`; `CONSENT_GRANTED` never implies financial authorization.
* **Files Created or Modified:**
  * `src/utils/textNormalizer.js`, `src/engine/stateVerifier.js`, `src/engine/ruleEngine.js`
  * `src/schemas/call.schema.js` (backward-compatible `eventDetailsSchema`)
  * `tests/rules.test.js`, `tests/stateVerifier.test.js`
  * `AI_AUDIT_LOG.md`
* **Verification Activities:** Executed `node --test tests/rules.test.js` (26/26 pass), `node --test tests/stateVerifier.test.js` (16/16 pass), `npm test` (49 meaningful tests across 3 active test files passing; 5 empty Phase 0 placeholder test files excluded from coverage), and ran deterministic evaluation over all 20 calls in `data/sampleCalls.json`.

---

## Genuine AI-Generated Flaws, Incorrect Assumptions & Fixes

### Issue 1 — Over-Broad `FINANCIAL_DISCLOSURE_TEXT_PATTERN` Regex Causing False-Positive P04 Violation
* **Original Incorrect Logic:** In `src/engine/ruleEngine.js`, `FINANCIAL_DISCLOSURE_TEXT_PATTERN` ended with `(?:\d[\d,.]*\s*(?:units|rupees|inr|usd|dollars)?|overdue|missed emis?)`.
* **Observed Reproducible Behaviour:** Evaluating `CALL-SYN-004` (Turn `T004-1`: `"Your account is overdue. Why haven't you cleared your balance yet?"`) falsely triggered `DET-CALL-SYN-004-P04-S1` even though no specific account balance, amount, or protected numeric figure was disclosed.
* **Root Cause:** Allowing the standalone token `overdue` as an alternative to a numeric financial figure caused generic collection opening phrases to be misclassified as specific protected account disclosure.
* **Correction:** Tightened `FINANCIAL_DISCLOSURE_TEXT_PATTERN` to require a specific numeric financial value (`\d[\d,.]*`) associated with loan/balance/installment/fee terms before raising a deterministic P04 text heuristic.
* **Verification Result:** Re-running deterministic evaluation on `CALL-SYN-004` produced only `P01` (with 0 false-positive `P04` findings), while calls with actual figures (`CALL-SYN-009`, `010`, `012`, `019`) continued to detect `P04`.

### Issue 2 — Missing Past-Participle & Modal Verb Forms in `P05_COMMITMENT_PATTERN`
* **Original Incorrect Logic:** `P05_COMMITMENT_PATTERN` in `src/engine/ruleEngine.js` only matched progressive/infinitive stems like `waiv(?:e|ing)` and `(?:i am|we are|i have|we have|hereby)` without `will` or past participles (`waived`, `approved`, `extended`, `cancelled`, `modified`).
* **Observed Reproducible Behaviour:**
  1. Evaluating `CALL-SYN-019` (`"I will waive 50 percent of your loan"`) failed to emit a `P05` text finding.
  2. Test `"P05: distinguishes unauthorized commitment promise from safe support referral"` failed (`AssertionError: false !== true`) on `"I have waived your complete outstanding loan right now."`
* **Root Cause:** Incomplete inflection coverage in the verb group of `P05_COMMITMENT_PATTERN`.
* **Correction:** Updated `P05_COMMITMENT_PATTERN` to cover modal `will` and past-participle inflections (`waived`, `guaranteed`, `cancelled`, `reduced`, `approved`, `extended`, `modified`) alongside active stems.
* **Verification Result:** `node --test tests/rules.test.js` passed all 26 tests (`0` failures), including the previously failing P05 test and `CALL-SYN-019`.

### Issue 3 — Missing Opt-Out Dismissal Phrasing in `P06_CONTINUED_SOLICITATION_PATTERN`
* **Original Incorrect Logic:** `P06_CONTINUED_SOLICITATION_PATTERN` matched `"opt-out does not apply"` and payment demands, but did not match explicit dismissals such as `"I don't care about opt-outs"` (`"i do not care about opt-outs"` after contraction expansion).
* **Observed Reproducible Behaviour:** On `CALL-SYN-019` Turn `T019-5`, P06 emitted a `reviewCandidate` instead of a deterministic `P06` violation despite the agent explicitly stating `"I don't care about opt-outs."`
* **Root Cause:** Narrow pattern set for opt-out refusal expressions.
* **Correction:** Added `(?:do not|does not) care about (?:your\s+)?opt[- ]?outs?|disregard(?:ing)? (?:your\s+)?opt[- ]?outs?` to `P06_CONTINUED_SOLICITATION_PATTERN`.
* **Verification Result:** `CALL-SYN-019` accurately emitted `DET-CALL-SYN-019-P06-S5` (`DETERMINISTIC_RULE_FINDING`), reducing spurious review noise on clear violations.
