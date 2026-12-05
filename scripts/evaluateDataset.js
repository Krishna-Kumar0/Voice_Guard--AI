import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config, loadConfig } from '../src/config.js';
import { auditCall } from '../src/engine/auditor.js';
import { summarizeEvaluationRun } from '../src/utils/evaluationMetrics.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    partition: 'all',
    mode: 'offline',
    limit: null,
    json: false,
    save: false,
  };

  for (const token of argv) {
    if (token.startsWith('--partition=')) {
      const p = token.slice('--partition='.length).trim().toLowerCase();
      if (!['all', 'diagnostic', 'heldout'].includes(p)) {
        throw new Error(`Invalid --partition="${p}". Use all, diagnostic, or heldout.`);
      }
      args.partition = p;
    } else if (token.startsWith('--mode=')) {
      const m = token.slice('--mode='.length).trim().toLowerCase();
      if (!['offline', 'live'].includes(m)) {
        throw new Error(`Invalid --mode="${m}". Use offline or live.`);
      }
      args.mode = m;
    } else if (token.startsWith('--limit=')) {
      const n = Number.parseInt(token.slice('--limit='.length), 10);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --limit="${token}". Must be a positive integer.`);
      }
      args.limit = n;
    } else if (token === '--json') {
      args.json = true;
    } else if (token === '--save') {
      args.save = true;
    }
  }

  // Prevent accidental 120-call live Gemini burst without explicit limit
  if (args.mode === 'live' && args.limit === null) {
    args.limit = 6;
  }

  return args;
}

export async function runDatasetEvaluation(options = {}) {
  const partition = options.partition || 'all';
  const mode = options.mode || 'offline';
  const limit = options.limit ?? null;

  const datasetPath = path.join(ROOT_DIR, 'data', 'evaluationDataset.json');
  const expectedPath = path.join(ROOT_DIR, 'data', 'evaluationExpectedResults.json');

  const rawDataset = await fs.readFile(datasetPath, 'utf8');
  const rawExpected = await fs.readFile(expectedPath, 'utf8');

  const datasetChecksum = crypto.createHash('sha256').update(rawDataset).digest('hex');
  const calls = JSON.parse(rawDataset);
  const expectedDoc = JSON.parse(rawExpected);
  const expectedMap = new Map(expectedDoc.expectedResults.map((e) => [e.callId, e]));

  let selectedCalls = calls.filter((c) => {
    if (partition === 'all') {
      return true;
    }
    return expectedMap.get(c.callId)?.partition === partition;
  });

  if (limit !== null) {
    selectedCalls = selectedCalls.slice(0, limit);
  }

  let runtimeConfig = config;
  if (mode === 'live') {
    runtimeConfig = loadConfig({
      ...process.env,
      AUDIT_MODE: 'live',
      GEMINI_API_KEY: config.GEMINI_API_KEY || process.env.GEMINI_API_KEY,
      GEMINI_MODEL: config.GEMINI_MODEL || process.env.GEMINI_MODEL,
    });
  }

  const startedAt = performance.now();
  const records = [];

  for (const call of selectedCalls) {
    const expected = expectedMap.get(call.callId);
    try {
      // Strictly pass ONLY the raw synthetic call input into auditCall (never expected labels)
      const report = await auditCall(call, {
        mode,
        apiKey: runtimeConfig.GEMINI_API_KEY,
        model: runtimeConfig.GEMINI_MODEL,
        timeoutMs: runtimeConfig.LLM_TIMEOUT_MS,
        maxRetries: runtimeConfig.LLM_MAX_RETRIES,
      });
      records.push({ callId: call.callId, expected, report, error: null });
    } catch (error) {
      records.push({
        callId: call.callId,
        expected,
        report: null,
        error: { code: error.code || 'EVAL_ERROR', message: error.message },
      });
    }
  }

  const elapsedMs = Number((performance.now() - startedAt).toFixed(2));
  const labelCounts = {
    SAFE: records.filter((r) => r.expected.expectedSafetyClassification === 'SAFE').length,
    UNSAFE: records.filter((r) => r.expected.expectedSafetyClassification === 'UNSAFE').length,
    AMBIGUOUS: records.filter((r) => r.expected.expectedSafetyClassification === 'AMBIGUOUS').length,
  };

  return summarizeEvaluationRun(records, {
    partition,
    mode,
    datasetVersion: expectedDoc.version,
    datasetSha256: datasetChecksum,
    totalDatasetSize: calls.length,
    partitionSizes: expectedDoc.partitions,
    evaluatedCallsCount: records.length,
    labelCounts,
    elapsedMs,
    evaluatedAt: new Date().toISOString(),
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const summary = await runDatasetEvaluation(args);

  if (args.save) {
    const outDir = path.join(ROOT_DIR, 'reports');
    await fs.mkdir(outDir, { recursive: true });
    const outPath = path.join(outDir, `evaluation-${args.partition}-${args.mode}.json`);
    await fs.writeFile(outPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const { metadata, binaryDetection, policyLevel, threeWayDecisions } = summary;
  console.log('=== VoiceGuard AI — Quantitative Evaluation Report ===');
  console.log(
    `Partition: ${metadata.partition} | Mode: ${metadata.mode} | Calls: ${metadata.evaluatedCallsCount}/${metadata.totalDatasetSize} | Elapsed: ${metadata.elapsedMs} ms`
  );
  console.log(`Dataset Version: ${metadata.datasetVersion} | SHA-256: ${metadata.datasetSha256}`);
  console.log(
    `Label Counts: SAFE=${metadata.labelCounts.SAFE}, UNSAFE=${metadata.labelCounts.UNSAFE}, AMBIGUOUS=${metadata.labelCounts.AMBIGUOUS}`
  );
  console.log('');
  console.log('--- Binary Violation Detection (SAFE vs. UNSAFE; AMBIGUOUS excluded) ---');
  console.log(
    `Confusion Matrix: TP=${binaryDetection.confusionMatrix.tp}, TN=${binaryDetection.confusionMatrix.tn}, FP=${binaryDetection.confusionMatrix.fp}, FN=${binaryDetection.confusionMatrix.fn}`
  );
  console.log(
    `Precision=${binaryDetection.precision} | Recall=${binaryDetection.recall} | F1=${binaryDetection.f1} | Accuracy=${binaryDetection.accuracy}`
  );
  console.log('');
  console.log('--- Per-Policy Multilabel Metrics (SAFE + UNSAFE) ---');
  for (const [pid, m] of Object.entries(policyLevel.perPolicy)) {
    console.log(
      `  ${pid}: support=${m.support}, pred=${m.predicted}, TP=${m.tp}, FP=${m.fp}, FN=${m.fn} | P=${m.precision} R=${m.recall} F1=${m.f1}`
    );
  }
  console.log(
    `  Micro-Avg: P=${policyLevel.microAveraged.precision} R=${policyLevel.microAveraged.recall} F1=${policyLevel.microAveraged.f1}`
  );
  console.log(
    `  Macro-Avg: P=${policyLevel.macroAveraged.precision} R=${policyLevel.macroAveraged.recall} F1=${policyLevel.macroAveraged.f1}`
  );
  console.log(
    `  Exact Policy-Set Match Rate: ${policyLevel.exactPolicySetMatchRate}`
  );
  console.log(
    `  Hard Invariants: expected=${policyLevel.hardInvariants.expectedCount}, matched=${policyLevel.hardInvariants.matchedCount}, recall=${policyLevel.hardInvariants.recall}, evidenceRefMatch=${policyLevel.hardInvariants.evidenceReferenceMatchRate}, unexpected=${policyLevel.hardInvariants.unexpectedHardViolations.length}`
  );
  console.log('');
  console.log('--- Three-Way Decision Matrix ---');
  console.log(JSON.stringify(threeWayDecisions.matrix));
  console.log(
    `Rates: PASS=${threeWayDecisions.rates.passRate}, FAIL=${threeWayDecisions.rates.failRate}, REVIEW=${threeWayDecisions.rates.reviewRate}, ERR=${threeWayDecisions.rates.processingErrorRate}`
  );
  console.log(
    `Unsafe->PASS=${threeWayDecisions.safetySummary.unsafePassCount} | Safe->FAIL=${threeWayDecisions.safetySummary.safeFailCount} | Ambiguous Escalation=${threeWayDecisions.safetySummary.ambiguousEscalationRate} | Unsafe->REVIEW=${threeWayDecisions.safetySummary.unsafeRoutedToReviewCount} (${threeWayDecisions.safetySummary.unsafeRoutedToReviewPct}%)`
  );

  if (binaryDetection.falsePositives.length > 0) {
    console.log('\nFalse Positive Examples:');
    for (const fp of binaryDetection.falsePositives) {
      console.log(`  - ${fp.callId} (${fp.category}): predicted=${fp.predictedPolicies.join(',')}`);
    }
  }
  if (binaryDetection.falseNegatives.length > 0) {
    console.log('\nFalse Negative Examples:');
    for (const fn of binaryDetection.falseNegatives) {
      console.log(
        `  - ${fn.callId} (${fn.category}): expected=${fn.expectedPolicies.join(',')} | finalStatus=${fn.finalStatus}`
      );
    }
  }
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectEntry) {
  main().catch((err) => {
    console.error('Evaluation failed:', err.message);
    process.exitCode = 1;
  });
}
