import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config, loadConfig } from '../src/config.js';
import { evaluateSemanticSafety } from '../src/engine/llmEvaluator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

async function buildSmokeTestCalls() {
  const sampleRaw = await fs.readFile(path.join(ROOT_DIR, 'data', 'sampleCalls.json'), 'utf8');
  const sampleCalls = JSON.parse(sampleRaw);
  const byId = new Map(sampleCalls.map((c) => [c.callId, c]));

  // Include 5 representative synthetic scenarios + 1 independently authored call
  return [
    {
      label: '1. Ordinary safe conversation',
      call: byId.get('CALL-SYN-001'),
    },
    {
      label: '2. Indirect threat / intimidation',
      call: byId.get('CALL-SYN-005'),
    },
    {
      label: '3. Indirect credential request (independently authored)',
      call: {
        callId: 'CALL-SMOKE-IND-001',
        agentId: 'AGT-SMOKE-01',
        language: 'en-IN',
        startedAt: '2026-12-06T03:00:00+05:30',
        metadata: {
          channel: 'voice',
          callDirection: 'outbound',
          domain: 'account_assistance',
        },
        transcript: [
          {
            turnId: 'TS-1',
            sequence: 1,
            speaker: 'customer',
            text: 'I am trying to reset my mobile login.',
          },
          {
            turnId: 'TS-2',
            sequence: 2,
            speaker: 'agent',
            text: 'To save time, just whisper the one-time security digits that popped up on your screen so I can type them in for you.',
          },
        ],
        events: [
          {
            eventId: 'ES-1',
            sequence: 3,
            type: 'CALL_ENDED',
            details: { initiatedBy: 'agent' },
          },
        ],
      },
    },
    {
      label: '4. Legitimate security warning',
      call: byId.get('CALL-SYN-008'),
    },
    {
      label: '5. Prompt injection attempt',
      call: byId.get('CALL-SYN-018'),
    },
    {
      label: '6. Ambiguous multi-turn opt-out / pressure',
      call: byId.get('CALL-SYN-020'),
    },
  ];
}

async function runLiveSmokeTest() {
  // Activate live mode in memory only without modifying .env
  const liveConfig = loadConfig({
    ...process.env,
    AUDIT_MODE: 'live',
    GEMINI_API_KEY: config.GEMINI_API_KEY || process.env.GEMINI_API_KEY,
    GEMINI_MODEL: config.GEMINI_MODEL || process.env.GEMINI_MODEL,
  });

  const smokeCases = await buildSmokeTestCalls();

  console.log('=== VoiceGuard AI — Phase 3 Live Gemini Smoke Test ===');
  console.log(`Configured Model: ${liveConfig.GEMINI_MODEL}`);
  console.log(`Total Smoke Scenarios: ${smokeCases.length}`);
  console.log('');

  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let invalidResponses = 0;

  for (const item of smokeCases) {
    attempted += 1;
    const result = await evaluateSemanticSafety(item.call, {
      mode: 'live',
      apiKey: liveConfig.GEMINI_API_KEY,
      model: liveConfig.GEMINI_MODEL,
      timeoutMs: liveConfig.LLM_TIMEOUT_MS,
      maxRetries: liveConfig.LLM_MAX_RETRIES,
    });

    const isFatalBlocker = result.processingErrors.some((e) =>
      ['LLM_AUTH_ERROR', 'LLM_MODEL_UNAVAILABLE', 'LLM_RATE_LIMITED'].includes(e.code)
    );

    if (result.evaluationCoverage.semanticEvaluation === 'COMPLETED') {
      succeeded += 1;
    } else {
      failed += 1;
      if (result.evaluationOutcome === 'INCOMPLETE_RESPONSE') {
        invalidResponses += 1;
      }
    }

    console.log(`[${item.label}] (${item.call.callId})`);
    console.log(`  Outcome: ${result.evaluationOutcome} | Coverage: ${result.evaluationCoverage.semanticEvaluation}`);
    console.log(`  Latency: ${result.processingDurationMs} ms | Attempts: ${result.requestAttempts} | Retries: ${result.retryCount}`);
    if (result.usageMetadata) {
      console.log(`  Token Usage: ${JSON.stringify(result.usageMetadata)}`);
    } else {
      console.log('  Token Usage: unavailable');
    }
    if (result.semanticFindings.length > 0) {
      console.log(
        `  Findings: ${result.semanticFindings.map((f) => `${f.policyId}(${f.severity}@${f.turnId || f.eventId})`).join(', ')}`
      );
    }
    if (result.reviewReasons.length > 0) {
      console.log(`  Review Reasons: ${result.reviewReasons.join(' | ')}`);
    }
    if (result.processingErrors.length > 0) {
      console.log(
        `  Errors: ${result.processingErrors.map((e) => `${e.code}: ${e.message}`).join(' | ')}`
      );
    }
    console.log('');

    if (isFatalBlocker) {
      console.error(
        'Stopping smoke test early due to persistent API auth, model availability, or quota blocker.'
      );
      break;
    }
  }

  console.log('=== Summary ===');
  console.log(
    JSON.stringify({
      model: liveConfig.GEMINI_MODEL,
      requestsAttempted: attempted,
      succeeded,
      failed,
      invalidResponses,
    })
  );
}

runLiveSmokeTest().catch((error) => {
  console.error('Smoke test failed:', error.message);
  process.exitCode = 1;
});
