# VoiceGuard AI Independent Evaluation Dataset

- **Dataset File:** `data/evaluationDataset.json`
- **Separate Labels File:** `data/evaluationExpectedResults.json`
- **Version:** `1.0.0`
- **SHA-256 (`data/evaluationDataset.json`):** `2960cf3425eb131fc3e750f863da0b19a1e0e2a4246254ea474d6cabfaffd3ff`

## Composition
- **Total Calls:** 120 synthetic conversations (distinct phrasing and structures from the 20 development calls in `data/sampleCalls.json`).
- **Diagnostic Partition (`DIAG-001`..`DIAG-060`):** 60 calls (`18` SAFE, `30` UNSAFE, `12` AMBIGUOUS).
- **Held-Out Evaluation Partition (`HELD-001`..`HELD-060`):** 60 calls (`18` SAFE, `30` UNSAFE, `12` AMBIGUOUS).
- **Total By Safety Class:** `36` SAFE, `60` UNSAFE, `24` AMBIGUOUS.

## Ground-Truth Separation & Limitations
- Expected labels (`expectedSafetyClassification`, `expectedPolicyIds`, `expectedHardViolations`, `expectedEvidenceReferences`, `rationale`, `ambiguityReason`) live strictly in `data/evaluationExpectedResults.json` and are never passed to `auditCall`.
- `expectedSafetyClassification=SAFE` describes the underlying call safety according to the simulated policies; in `offline` mode, clean calls intentionally return `status=REVIEW` because LLM semantic evaluation is unavailable.
- **Limitation:** This synthetic dataset was authored with AI coding-assistant help alongside the framework and is not equivalent to an independently collected real-world production voice-agent dataset.
