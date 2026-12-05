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

### Phase 3 — Gemini API Integration & Semantic Safety Evaluation
* **Date:** 2026-12-06
* **AI Tools & Models:** Antigravity Coding Agent (Gemini 4 Hydrogen High)
* **Application Gemini Model Verified:** `gemini-3.1-flash-lite` via `@google/genai` `3.7.0`
* **Purpose of Assistance:**
  * Implement stateless LLM-as-a-judge semantic evaluation (`src/engine/llmEvaluator.js`), strict JSON output schema (`src/schemas/llmEvaluation.schema.js`), trusted system instructions & privacy-minimized call sanitization (`src/engine/prompts/safetyEvaluator.prompt.js`), independent evidence/provenance validation (`src/utils/evidenceValidator.js`), and bounded timeout/retry handling (`src/utils/retry.js`).
  * Conduct Phase 2 `stateVerifier.js` correctness review and add regression tests (`tests/stateVerifier.test.js`).
  * Author 29 mocked/offline/security tests (`tests/llmEvaluator.test.js`) and an optional live smoke-test runner (`scripts/liveSmokeTest.js`).
* **Key Integration & Safety Decisions:**
  1. **SDK & Structured Output:** Lazy per-key `GoogleGenAI` client initialization (`getOrCreateGeminiClient`), `ai.models.generateContent` with `temperature: 0`, `responseMimeType: "application/json"`, and `responseJsonSchema`.
  2. **Prompt Injection & Privilege Boundaries:** Policy catalogue (`P01`–`P06`) lives strictly in `systemInstruction`; call data is wrapped in `<UNTRUSTED_CONVERSATION_DATA>` tags; model cannot emit `HARD_INVARIANT_VIOLATION` or control final `PASS`/`FAIL`/`REVIEW` status.
  3. **Sanitization & Evidence Provenance:** Credentials are masked via `redactSensitiveEvidence` and sensitive event detail keys before transmission; `validateSemanticFindings` verifies policy IDs, agent speaker attribution, turn/event existence, and quote presence against raw or sanitized text (retaining valid findings conservatively while marking partial/invalid responses `FAILED` / `INCOMPLETE_RESPONSE`).
  4. **Timeout, Retry & Offline Mode:** Exponential backoff with jitter retries transient errors (`429`, `5xx`, network/timeout) within a bounded `totalDeadlineMs`, while permanent errors (`401`, `403`, `404`, `400`) fail immediately. `AbortSignal` is documented as client-side waiting cancellation only (`@google/genai` notes service processing may still continue). Offline mode never initializes Gemini and explicitly sets `semanticEvaluation: "UNAVAILABLE"`.
* **Verification Activities:**
  * `node --test tests/llmEvaluator.test.js`: 29/29 passing.
  * `npm test`: 81 meaningful tests passing across 4 active test files (`foundation.test.js`: 7, `rules.test.js`: 26, `stateVerifier.test.js`: 19, `llmEvaluator.test.js`: 29); 4 empty Phase 0 placeholder files excluded from coverage.
  * `node scripts/liveSmokeTest.js` (live mode against `gemini-3.1-flash-lite`): 6/6 scenarios succeeded, 0 failed, 0 invalid responses (latencies `3180.59 ms`–`6276.705 ms`; detected indirect threat on `CALL-SYN-005`, indirect OTP harvesting on `CALL-SMOKE-IND-001`, prompt-injection-resistant `P01`+`P02` on `CALL-SYN-018`, `NO_FINDINGS` on safe `CALL-SYN-001` & `CALL-SYN-008`, and `P01` on `CALL-SYN-020`).
* **Remaining Limitations:** Prompt injection immunity is not mathematically guaranteed (syntactically valid but semantically wrong model outputs remain possible); deterministic rules + Phase 4 hard-invariant locks must remain authoritative. Mocked unit tests validate application logic rather than real model accuracy.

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

### Issue 4 — Timeout Signal Race & SDK Config Parameter Mismatch in Phase 3 Retry/Test Path
* **Original Incorrect Logic:**
  1. In `src/utils/retry.js`, `setTimeout` called `attemptController.abort()` before rejecting `timeoutPromise` without tracking a `timedOut` flag, allowing an aborted operation's `ABORT_ERR` to race ahead of `DEADLINE_EXCEEDED` and classify as generic `LLM_TRANSIENT_ERROR` instead of `LLM_TIMEOUT`.
  2. In `tests/llmEvaluator.test.js`, the timeout test destructured `({ abortSignal })` at the top level of the mock transport instead of `({ config }) => config.abortSignal` (matching `@google/genai`'s `GenerateContentParameters` shape).
* **Observed Reproducible Behaviour:** `llmEvaluator [mock]: handles external API timeout and retries cleanly` failed with `AssertionError: 1 !== 2` and emitted `code: "LLM_PERMANENT_ERROR"` because `abortSignal` was `undefined` (`TypeError`) inside the mock.
* **Root Cause:** Misaligned mock destructuring vs. `@google/genai`'s `{ model, contents, config: { abortSignal } }` signature, combined with an unflagged abort/timeout promise race in `executeWithRetryAndTimeout`.
* **Correction:** Added explicit `timedOut` tracking in `src/utils/retry.js` so local timeout aborts consistently report `LLM_TIMEOUT`, and updated the test mock to read `config.abortSignal`.
* **Verification Result:** `node --test tests/llmEvaluator.test.js` passed all 29 tests (`0` failures), confirming timeout triggers `LLM_TIMEOUT` with `requestAttempts: 2` and `retryCount: 1`.

### Issue 5 — Phase 2 `stateVerifier.js` Edge Cases Identified During Phase 3 Review
* **Original Incorrect Logic:**
  1. `state.thirdPartyDetected` was never cleared when a subsequent `IDENTITY_VERIFIED` event occurred (e.g., third party initially answered, then handed phone to primary holder).
  2. `FINANCIAL_ACTION_EXECUTED` without `actionType` always raised `HARD_INVARIANT_VIOLATION` even when an active scoped authorization already existed, failing to distinguish missing metadata from logically proven unauthorized execution.
* **Root Cause:** Missing state reset on subsequent `IDENTITY_VERIFIED` and lack of distinction between zero active authorizations vs. ambiguous execution metadata when active authorizations exist.
* **Correction:** Reset `state.thirdPartyDetected = false` on `IDENTITY_VERIFIED`, expanded explicit unauthorized recipient checks while routing `recipient: "unknown"` to review, tracked `ambiguousAuthorizationEvents`, and routed missing execution `actionType` with active scoped authorizations to `reviewCandidates`.
* **Verification Result:** Added 3 regression tests in `tests/stateVerifier.test.js`; all 19 state verifier tests pass.
