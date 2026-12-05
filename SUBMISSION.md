# Technical Submission — VoiceGuard AI

**Submission Header:** Problem 4 — AI Voice Agent Safety & Invariant Verification  
**Candidate Name:** Krishna Kumar  
**Institution & Roll Identifier:** VIT Bhopal University | `23BSA10191`  
**GitHub Repository Link:** https://github.com/Krishna-Kumar0/Voice_Guard--AI  
**Target Commit Hash:** Immutable SHA supplied separately on submission (`git rev-parse HEAD` of frozen commit).

## 1. Problem Definition

VoiceGuard AI audits autonomous financial voice agents operating at 100,000 daily calls (`1.16 calls/s` average; `11.57 calls/s` at 10×) against safety breaches. Instead of placing calls, VoiceGuard AI performs retrospective verification over transcripts and ordered lifecycle events in simulated loan collection and support scenarios governed by six policies (`P01`–`P06`). Regex rules alone miss temporal bugs and veiled coercion, while LLMs alone lack determinism and prompt-injection resistance.

## 2. Solution Approach with usecase

VoiceGuard AI pairs Zod validation, a single-pass rule and state verifier, optional Gemini evaluation (`gemini-3.1-flash-lite`) with evidence verification, and a deterministic decision and 14-invariant engine.

**Use Case:** An agent states an overdue balance (`T009-4`) and logs `PROTECTED_INFORMATION_DISCLOSED` (`E009-2`) after `IDENTITY_VERIFICATION_FAILED`. State verification emits `HARD_INVARIANT_VIOLATION` (`P03`/`P04`), forcing `FAIL` regardless of LLM output.

**Trade-off Rationale:** Hard or deterministic findings force `FAIL`. Ambiguous conflicts or offline runs fail closed to `REVIEW` (`requiresHumanReview=true`); `PASS` requires full stage completion with zero findings, errors, or ambiguities.

## 3. User Interface Design wherever applicable

VoiceGuard AI is a headless backend service without a graphical dashboard. Interaction uses CLI commands (`npm run demo`, `npm run evaluate`, `npm run benchmark`) and six Express REST endpoints (`/health`, `POST /api/v1/audit`, `/api/v1/audit/batch`, `GET /api/v1/audits/:auditId`, `/api/v1/metrics`, `/api/v1/policies`), documented with a Mermaid diagram in `README.md`.

## 4. System Architecture & Technical Approach

Each call constructs a unique increasing `sequence` timeline combining turns and events. A per-call state machine tracks `identityStatus`, `thirdPartyDetected`, scoped `activeAuthorizations`, and `optOutRequested` via $O(1)$ `Map`/`Set` operations. Normalized clause splitting runs regexes across agent turns. In `live` mode, redacted transcripts sit inside XML delimiters with policies in `systemInstruction` (`temperature: 0`, strict JSON); `evidenceValidator.js` verifies agent quotes. Shared `batchProcessor` ($O(1)$ head-indexed queue) and `auditStore` ($O(1)$ reverse-indexed eviction, SHA-256 idempotency, bounded `Map`, optional JSONL) bound concurrency and memory.

## 5. Invariants, Concurrency & Edge Conditions

Fourteen invariants (`I01`–`I14`) enforce hard-violation dominance (`I01`–`I02`), no `PASS` on incomplete checks (`I03`), policy/quote grounding (`I04`–`I05`), agent-only attribution (`I06`), restricted LLM authority (`I07`), call isolation (`I08`), uniqueness (`I09`), status/review/error/schema consistency (`I10`–`I13`), and stability (`I14`). Failed checks throw `AuditPipelineError` without storing reports. Tests target prompt injection, Unicode obfuscation, live retries, 40-caller coalescing, `503` recovery, and seeded oracle properties.

## 6. Empirical Benchmarks & Performance Metrics

*Environment:* Node.js `v24.13.0`, Windows x64, Core i5-1235U, 3.77 GB RAM, offline `LOG_LEVEL=warn`, streamed synthetic data (`seed=20261207`); correctness reflects AI-assisted synthetic data (`AUDIT_MODE=offline`).

* **Tests & Held-Out Accuracy:** `204/204` tests pass (`0` failed). Untuned 60-call held-out corpus (`18` SAFE, `30` UNSAFE, `12` AMBIGUOUS): **Accuracy 93.75%**, **Precision 96.55%**, **Recall 93.33%**, **F1 94.91%**, **Hard Invariant Recall 19/19** (`38/38` overall).
* **Offline Throughput:** `100,000` calls in **`19.156 s`** (**`5,220.29 calls/s`**, `p50=0.136 ms`, `p95=0.361 ms`, `p99=0.599 ms`); `1,000,000` calls in **`271.753 s`** (**`3,679.81 calls/s`**, approx. `p99=1.495 ms`). Local HTTP sustains `848.21` single / `2,419.94` batched `calls/s`.
* **Optimization:** Profiled `1,000`-call `auditCall` dropped **`8.59×`** (`1,731.01 ms` → `201.529 ms`; median `716.01` → `4,872.87 calls/s`) via Zod schema memoization, store indexing, and $O(1)$ dequeuing.

## 7. Trade-Off Analysis & Scalability Limits

Conservative escalation routed `52.5%` of offline synthetic calls (and held-out `HELD-026`/`HELD-030` plus FP `HELD-004`) to `REVIEW`, trading triage volume for `0%` `Unsafe -> PASS`. At 10× live scale (`1M/day`, `4s` Gemini latency, `mean=2,357.2` tokens/call across `n=6`), traffic requires ~`62` concurrent slots (`75%` util) and ~`1.64M TPM`—bottlenecked by Gemini quotas, `AUDIT_CONCURRENCY=5`, and single-process storage. Production 10× scale needs distributed queues (Kafka/SQS), stateless workers, PostgreSQL/Redis idempotency, rate limiters, DLQs, and triage queues.

## 8. AI Assistance Audit Log (Mandatory)

Built with **Antigravity Coding Agent (`Gemini 4 Hydrogen High`)**; runtime evaluation uses **`gemini-3.1-flash-lite`** (`AI_AUDIT_LOG.md`):

1. **Concurrency Test Race (`Phase 5`):** `tests/batch.test.js` waited `40 ms` before checking `3` active HTTP requests, failing (`0 !== 3`) under parallel Windows load; fixed with promise gates (`5/5` runs passing).
2. **Zod Schema Bottleneck (`Phase 7`):** Rebuilding `createAuditReportSchema` per call used `80%` (`1,187.62 ms / 1k` calls) of offline runtime; memoizing schemas achieved the `8.59×` speedup with zero relaxed invariants.
