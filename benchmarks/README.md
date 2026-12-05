# VoiceGuard AI — Benchmarking Suite (Phase 7)

This directory contains VoiceGuard AI's reproducible performance benchmarking, synthetic streaming workload generator, HTTP/backpressure stress suite, and bounded simulated-live scheduler tests.

## Benchmark Levels

| Level | Target | Implementation | What It Measures |
|---|---|---|---|
| **Level A** | Deterministic Engine | `benchmarks/benchmark.js` | `evaluateDeterministicRules` (`parseCall`, timeline sort, text normalization, regex rules, structured-state verification). |
| **Level B** | Complete Offline Pipeline | `benchmarks/benchmark.js` | Full `auditCall(..., { mode: 'offline' })` including input validation, decision precedence, 14 system invariants, and output report validation. |
| **Level C** | Local Express REST API & Scheduler | `benchmarks/httpBenchmark.js` | End-to-end HTTP requests (`POST /api/v1/audit`, `POST /api/v1/audit/batch`, duplicates, 503 backpressure, concurrency levels `1/2/5/10/20`, sustained arrival-rate windows). |
| **Level D** | Simulated Live I/O | `benchmarks/simulatedLiveBenchmark.js` | Full `auditCall` + `batchProcessor` + retry + response validator over mocked `@google/genai` with artificial `2s / 4s / 6s` delays. **Does not measure real Gemini provider capacity.** |
| **Level E** | Real Gemini Observations & Theory | `benchmarks/benchmark.js --suite=capacity` | Historical Gemini latencies/tokens from Phases 3, 4, and 6 combined with Little's Law concurrency and token budget estimates. |

## Reproducible Commands

```powershell
# Default quick offline benchmark (1,000 calls x 3 repeats + 100 warmup, no API key required)
npm run benchmark

# Specific offline scale runs
npm run benchmark -- --calls=1000 --repeats=3 --save
npm run benchmark -- --calls=10000 --repeats=3 --save
npm run benchmark -- --calls=100000 --repeats=1 --save

# Component profile & LOG_LEVEL fairness comparison (info vs warn)
npm run benchmark -- --suite=profile --calls=1000

# Storage, JSONL append, atomic compaction & duplicate lookup
npm run benchmark -- --suite=storage --calls=1000

# Long-conversation & worst-case obfuscated inputs
npm run benchmark -- --suite=worstcase

# Level E historical Gemini stats & theoretical concurrency / token capacity tables
npm run benchmark -- --suite=capacity

# Level C HTTP, concurrency (1,2,5,10,20), backpressure 503 & arrival-rate suite
node benchmarks/httpBenchmark.js --save

# Level D Bounded Simulated Live I/O benchmark (mocked delays)
node benchmarks/simulatedLiveBenchmark.js --save

# Generate standalone streaming JSONL workload file (into Git-ignored reports/)
node benchmarks/generateDataset.js --count=1000 --seed=20261207 --out=reports/workload-1000.jsonl
```

## Methodology & Guardrails

* **Deterministic Streaming Workload (`generateDataset.js`):** Uses Mulberry32 seeded PRNG (numeric seed `20261207`, not an execution date) yielding one call at a time ($O(1)$ working heap) modeled after `data/sampleCalls.json` archetypes (`30%` safe, `25%` explicit policy, `20%` hard invariant, `15%` ambiguous, `10%` multi-policy; `50%` short, `35%` medium, `15%` long) with unique `callId`s so idempotency does not inflate primary throughput.
* **Level A Scope Note:** Level A measures direct `evaluateDeterministicRules` execution only (deterministic rules + structured-state verifier); its counts reflect `findingsDetected`, `uncertainReviewNeeded`, and `noFindings` rather than complete `auditCall` verdicts or semantic checks.
* **Latency Percentiles (`benchmarkUtils.js`):** Up to `100,000` calls use exact nearest-rank sorting (`Float64Array`); workloads exceeding `100,000` calls use a bounded `100,000`-sample seeded reservoir alongside exact global `min`, `max`, and `mean`.
* **Log Level Fairness:** `benchmarks/benchmark.js` defaults `LOG_LEVEL=warn` unless overridden via `LOG_LEVEL` so high-volume offline loops do not benchmark stdout serialization, and separately measures `LOG_LEVEL=info` vs `LOG_LEVEL=warn` (`--suite=profile`).
* **Git-Ignored Raw Artifacts:** Full per-run JSON outputs are stored in `reports/` (Git-ignored); a compact sanitized summary is committed at `benchmarks/results/summary.json`.
