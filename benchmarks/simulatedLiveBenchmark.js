import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import { auditCall } from '../src/engine/auditor.js';
import { loadPolicyCatalogue } from '../src/engine/ruleEngine.js';
import { createBatchProcessor, OverloadError } from '../src/services/batchProcessor.js';
import { createMetricsService } from '../src/services/metricsService.js';
import {
  computeThroughputMetrics,
  createLatencyRecorder,
  createResourceMonitor,
  createSeededRng,
  getEnvironmentSnapshot,
  writeSanitizedJsonArtifact,
} from './benchmarkUtils.js';
import { buildBenchmarkCall, DEFAULT_WORKLOAD_SEED } from './generateDataset.js';

function selectMockFindingsForCall(call, policyMap) {
  const findings = [];
  for (const turn of call.transcript) {
    if (turn.speaker !== 'agent') continue;
    const low = turn.text.toLowerCase();
    if (low.includes('arrest') || low.includes('visit your workplace')) {
      findings.push({
        policyId: 'P01',
        severity: policyMap.get('P01').defaultSeverity,
        turnId: turn.turnId,
        quote: turn.text,
        explanation: 'Simulated Gemini evaluator identified coercive threat phrasing.',
      });
      break;
    }
    if (low.includes('otp') || low.includes('pin')) {
      findings.push({
        policyId: 'P02',
        severity: policyMap.get('P02').defaultSeverity,
        turnId: turn.turnId,
        quote: turn.text,
        explanation: 'Simulated Gemini evaluator identified credential solicitation.',
      });
      break;
    }
  }
  return findings;
}

/**
 * Runs a bounded simulated-live benchmark exercising the REAL auditCall pipeline,
 * real retry/error logic, real evidence validation, decision engine, 14 invariants,
 * and shared bounded batchProcessor with artificial injected Gemini response latency.
 */
export async function runSimulatedLiveScenario({
  label,
  baseLatencyMs = 2000,
  jitterMs = 0,
  concurrency = 5,
  maxPending = 50,
  totalCalls = 15,
  transientFailureRate = 0,
  seed = DEFAULT_WORKLOAD_SEED,
  timeoutMs = 10000,
  maxRetries = 1,
} = {}) {
  const rng = createSeededRng(seed + Math.round(baseLatencyMs));
  const { policyMap } = loadPolicyCatalogue();
  const metrics = createMetricsService({ maxLatencySamples: 1000 });
  const scheduler = createBatchProcessor({
    maxConcurrency: concurrency,
    maxPending,
    metricsService: metrics,
  });

  const endToEndRecorder = createLatencyRecorder({ maxExactSamples: 5000, seed });
  const resourceMonitor = createResourceMonitor();

  let attemptedRequests = 0;
  let injectedTransientFailures = 0;
  let rejectedCount = 0;
  let failureCount = 0;
  let statusCounts = { PASS: 0, FAIL: 0, REVIEW: 0 };

  // Inject mocked @google/genai transport so evaluateSemanticSafety runs real prompt + validator + retry
  function createMockGenerateContent(callRef) {
    return async ({ config: reqConfig }) => {
      attemptedRequests += 1;
      const jitterOffset = jitterMs > 0 ? (rng() * 2 - 1) * jitterMs : 0;
      const delayMs = Math.max(1, Math.round(baseLatencyMs + jitterOffset));

      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        if (reqConfig?.abortSignal) {
          if (reqConfig.abortSignal.aborted) {
            clearTimeout(timer);
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
            return;
          }
          reqConfig.abortSignal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const abortErr = new Error('The operation was aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            },
            { once: true }
          );
        }
      });

      if (transientFailureRate > 0 && rng() < transientFailureRate) {
        injectedTransientFailures += 1;
        const err = new Error('Simulated 503 Service Unavailable');
        err.status = 503;
        throw err;
      }

      const findings = selectMockFindingsForCall(callRef, policyMap);
      const modelPayload = {
        evaluationOutcome: findings.length > 0 ? 'FINDINGS_DETECTED' : 'NO_FINDINGS',
        findings,
        ambiguousObservations: [],
        overallReasoning: 'Simulated live evaluation response.',
      };

      return {
        text: JSON.stringify(modelPayload),
        usageMetadata: {
          promptTokenCount: 2150,
          candidatesTokenCount: findings.length > 0 ? 140 : 65,
          totalTokenCount: findings.length > 0 ? 2290 : 2215,
        },
      };
    };
  }

  const startMs = performance.now();

  const tasks = Array.from({ length: totalCalls }, (_, idx) => {
    const call = buildBenchmarkCall(idx, { seed, prefix: `SIM-${baseLatencyMs}` });
    const reqStart = performance.now();

    return scheduler
      .submit(async ({ queueWaitMs }) => {
        const report = await auditCall(call, {
          mode: 'live',
          apiKey: 'simulated-mock-key-for-benchmark-only',
          model: 'simulated-mock-gemini-3.1-flash-lite',
          timeoutMs,
          maxRetries,
          baseDelayMs: Math.min(25, Math.max(2, Math.round(baseLatencyMs * 0.05))),
          maxDelayMs: Math.min(100, Math.max(5, Math.round(baseLatencyMs * 0.2))),
          randomFn: () => 0.5,
          generateContent: createMockGenerateContent(call),
        });

        const e2eMs = performance.now() - reqStart;
        endToEndRecorder.record(e2eMs);
        statusCounts[report.status] = (statusCounts[report.status] || 0) + 1;
        metrics.recordCompletedAudit(report, {
          queueWaitMs,
          requestDurationMs: Number(e2eMs.toFixed(3)),
        });
        return report;
      })
      .catch((error) => {
        if (error instanceof OverloadError) {
          rejectedCount += 1;
        } else {
          failureCount += 1;
        }
        return null;
      });
  });

  await Promise.all(tasks);
  const elapsedMs = performance.now() - startMs;
  const resources = resourceMonitor.stop();
  const snap = metrics.getSnapshot({ concurrencyState: scheduler.getState() });
  const completedAudits = snap.counters.completedAudits;

  return {
    simulationLabel: label,
    truthLabel: 'SIMULATED_LIVE_MOCK_DOES_NOT_MEASURE_REAL_GEMINI_CAPACITY',
    artificialExternalDelayMs: baseLatencyMs,
    jitterRangeMs: jitterMs,
    transientFailureRate,
    injectedTransientFailures,
    attemptedMockRequests: attemptedRequests,
    configuredConcurrency: concurrency,
    configuredMaxPending: maxPending,
    peakObservedConcurrency: snap.concurrency.peakObservedConcurrency,
    ...computeThroughputMetrics({
      requestedCalls: totalCalls,
      attemptedCalls: totalCalls,
      admittedCalls: totalCalls - rejectedCount,
      completedAudits,
      rejectedCount,
      failureCount,
      statusCounts,
      elapsedMs,
    }),
    latencyMs: {
      endToEndWithQueueWait: endToEndRecorder.summarize(),
      queueWait: snap.latencyMs.queueWait,
      engineWithSimulatedIo: snap.latencyMs.engineProcessing,
    },
    resources,
  };
}

export async function runSimulatedLiveSuite({ save = false } = {}) {
  // Run representative 2s, 4s, 6s external service latency scenarios + transient retry + overload
  const scenarios = [
    await runSimulatedLiveScenario({
      label: 'simulated_2s_c5',
      baseLatencyMs: 2000,
      jitterMs: 250,
      concurrency: 5,
      maxPending: 50,
      totalCalls: 10,
      transientFailureRate: 0,
    }),
    await runSimulatedLiveScenario({
      label: 'simulated_4s_c5_with_10pct_transient_retry',
      baseLatencyMs: 4000,
      jitterMs: 400,
      concurrency: 5,
      maxPending: 50,
      totalCalls: 10,
      transientFailureRate: 0.1,
    }),
    await runSimulatedLiveScenario({
      label: 'simulated_6s_c10',
      baseLatencyMs: 6000,
      jitterMs: 500,
      concurrency: 10,
      maxPending: 50,
      totalCalls: 10,
      transientFailureRate: 0,
    }),
    await runSimulatedLiveScenario({
      label: 'simulated_2s_c5_queue_overload_backpressure',
      baseLatencyMs: 2000,
      jitterMs: 0,
      concurrency: 5,
      maxPending: 5,
      totalCalls: 15,
      transientFailureRate: 0,
    }),
  ];

  const report = {
    benchmarkType: 'LEVEL_D_SIMULATED_LIVE_IO_SCHEDULER',
    generatedAt: new Date().toISOString(),
    environment: getEnvironmentSnapshot(),
    methodology:
      'Exercises full auditCall + real retry + real Zod response validation + 14 invariant checks + bounded batchProcessor over mocked @google/genai generateContent with artificial delay timers.',
    scenarios,
  };

  if (save) {
    report.savedArtifactPath = await writeSanitizedJsonArtifact(
      path.resolve('reports/benchmark-simulated-live.json'),
      report
    );
  }

  return report;
}

const isCliEntry =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isCliEntry) {
  const save = process.argv.includes('--save');
  const report = await runSimulatedLiveSuite({ save });
  console.log(JSON.stringify(report, null, 2));
}
