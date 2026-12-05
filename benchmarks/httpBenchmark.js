import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { loadPolicyCatalogue } from '../src/engine/ruleEngine.js';
import {
  computeThroughputMetrics,
  createLatencyRecorder,
  createResourceMonitor,
  getEnvironmentSnapshot,
  writeSanitizedJsonArtifact,
} from './benchmarkUtils.js';
import {
  buildBenchmarkCall,
  DEFAULT_WORKLOAD_SEED,
} from './generateDataset.js';

function createHttpConfig(overrides = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    PORT: '3000',
    LOG_LEVEL: overrides.LOG_LEVEL || 'warn',
    AUDIT_MODE: 'offline',
    AUDIT_CONCURRENCY: String(overrides.AUDIT_CONCURRENCY ?? 5),
    MAX_PENDING_AUDITS: String(overrides.MAX_PENDING_AUDITS ?? 500),
    MAX_BATCH_SIZE: String(overrides.MAX_BATCH_SIZE ?? 50),
    MAX_TRANSCRIPT_TURNS: '200',
    MAX_CALL_EVENTS: '500',
    MAX_TURN_LENGTH: '4000',
    AUDIT_STORE_MAX_RECORDS: String(overrides.AUDIT_STORE_MAX_RECORDS ?? 5000),
    IDEMPOTENCY_TTL_MS: '86400000',
    REQUEST_BODY_LIMIT: '2mb',
    SHUTDOWN_TIMEOUT_MS: '5000',
    ...overrides,
  });
}

async function startIsolatedServer(configOverrides = {}, appOptions = {}) {
  const cfg = createHttpConfig(configOverrides);
  const app = createApp({
    config: cfg,
    policyCatalogue: loadPolicyCatalogue(),
    ...appOptions,
  });
  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    app,
    server,
    baseUrl,
    config: cfg,
    async close() {
      await app.locals.voiceguard.shutdown(2000);
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function sendSingleAuditHttp(baseUrl, callPayload, { idempotencyKey = null } = {}) {
  const t0 = performance.now();
  const headers = { 'Content-Type': 'application/json' };
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  const response = await fetch(`${baseUrl}/api/v1/audit`, {
    method: 'POST',
    headers,
    body: JSON.stringify(callPayload),
  });
  const body = await response.json();
  const requestLatencyMs = performance.now() - t0;
  return {
    httpStatus: response.status,
    reusedHeader: response.headers.get('x-idempotency-reused') === 'true',
    body,
    requestLatencyMs,
  };
}

async function sendBatchAuditHttp(baseUrl, calls) {
  const t0 = performance.now();
  const response = await fetch(`${baseUrl}/api/v1/audit/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ calls }),
  });
  const body = await response.json();
  const requestLatencyMs = performance.now() - t0;
  return {
    httpStatus: response.status,
    body,
    requestLatencyMs,
  };
}

/**
 * Closed-loop HTTP single-call benchmark across configured concurrency levels.
 */
export async function runConcurrencyComparison({
  concurrencyLevels = [1, 2, 5, 10, 20],
  callsPerLevel = 250,
  warmupCalls = 30,
  seed = DEFAULT_WORKLOAD_SEED,
  logLevel = 'warn',
} = {}) {
  const results = [];

  for (const level of concurrencyLevels) {
    const instance = await startIsolatedServer({
      AUDIT_CONCURRENCY: String(level),
      MAX_PENDING_AUDITS: String(Math.max(500, callsPerLevel * 2)),
      LOG_LEVEL: logLevel,
    });

    try {
      // Warmup
      for (let w = 0; w < warmupCalls; w += 1) {
        const wCall = buildBenchmarkCall(w, { seed, prefix: `WARM-C${level}` });
        await sendSingleAuditHttp(instance.baseUrl, wCall);
      }

      const baselineCounters = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const e2eLatency = createLatencyRecorder({ maxExactSamples: 50000, seed });
      const resourceMonitor = createResourceMonitor();
      const t0 = performance.now();

      let nextIdx = 0;
      let rejectedCount = 0;
      let failureCount = 0;
      const clientWorkers = Math.min(Math.max(level * 2, 16), callsPerLevel);

      async function worker() {
        while (true) {
          const idx = nextIdx;
          nextIdx += 1;
          if (idx >= callsPerLevel) {
            return;
          }
          const callPayload = buildBenchmarkCall(idx, {
            seed,
            prefix: `CONC-${level}`,
          });
          try {
            const res = await sendSingleAuditHttp(instance.baseUrl, callPayload);
            if (res.httpStatus === 200) {
              e2eLatency.record(res.requestLatencyMs);
            } else if (res.httpStatus === 503) {
              rejectedCount += 1;
            } else {
              failureCount += 1;
            }
          } catch {
            failureCount += 1;
          }
        }
      }

      await Promise.all(Array.from({ length: clientWorkers }, () => worker()));
      const elapsedMs = performance.now() - t0;
      const resources = resourceMonitor.stop();
      const metricsSnap = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();

      const completedAudits =
        metricsSnap.counters.completedAudits - baselineCounters.counters.completedAudits;
      const statusCounts = {
        PASS: metricsSnap.counters.passCount - baselineCounters.counters.passCount,
        FAIL: metricsSnap.counters.failCount - baselineCounters.counters.failCount,
        REVIEW: metricsSnap.counters.reviewCount - baselineCounters.counters.reviewCount,
      };

      const throughput = computeThroughputMetrics({
        requestedCalls: callsPerLevel,
        attemptedCalls: callsPerLevel,
        admittedCalls: completedAudits,
        completedAudits,
        rejectedCount,
        failureCount,
        duplicateCacheHits:
          metricsSnap.counters.duplicateReusedCount -
          baselineCounters.counters.duplicateReusedCount,
        statusCounts,
        elapsedMs,
      });

      results.push({
        configuredConcurrency: level,
        clientWorkers,
        ...throughput,
        peakObservedConcurrency: metricsSnap.concurrency.peakObservedConcurrency,
        boundedInvariantSatisfied:
          metricsSnap.concurrency.peakObservedConcurrency <= level,
        latencyMs: {
          engineProcessing: metricsSnap.latencyMs.engineProcessing,
          queueWait: metricsSnap.latencyMs.queueWait,
          endToEndHttp: e2eLatency.summarize(),
        },
        resources,
      });
    } finally {
      await instance.close();
    }
  }

  return results;
}

/**
 * Benchmarks single-call, batch, mixed, duplicate reuse, and backpressure/503 recovery over HTTP.
 */
export async function runHttpEndpointAndBackpressureBenchmark({
  singleCalls = 400,
  batchCalls = 400,
  batchSize = 25,
  mixedSingleCalls = 150,
  mixedBatchCalls = 150,
  duplicateConcurrentCallers = 40,
  seed = DEFAULT_WORKLOAD_SEED,
  logLevel = 'warn',
} = {}) {
  // 1. Single, Batch, Mixed & Duplicate scenarios on standard configuration (concurrency=5, pending=500)
  const instance = await startIsolatedServer({
    AUDIT_CONCURRENCY: '5',
    MAX_PENDING_AUDITS: '500',
    MAX_BATCH_SIZE: '50',
    LOG_LEVEL: logLevel,
  });

  let singleResult;
  let batchResult;
  let mixedResult;
  let duplicateResult;

  try {
    // Warmup
    for (let w = 0; w < 20; w += 1) {
      await sendSingleAuditHttp(
        instance.baseUrl,
        buildBenchmarkCall(w, { seed, prefix: 'HTTP-WARM' })
      );
    }

    // 1A. Single-call POST /api/v1/audit
    {
      const before = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const e2e = createLatencyRecorder({ maxExactSamples: 50000, seed });
      const resMon = createResourceMonitor();
      const t0 = performance.now();
      let idx = 0;
      let rejected = 0;
      let failed = 0;

      await Promise.all(
        Array.from({ length: 10 }, async () => {
          while (true) {
            const cur = idx++;
            if (cur >= singleCalls) return;
            const call = buildBenchmarkCall(cur, { seed, prefix: 'HTTP-SINGLE' });
            const r = await sendSingleAuditHttp(instance.baseUrl, call);
            if (r.httpStatus === 200) e2e.record(r.requestLatencyMs);
            else if (r.httpStatus === 503) rejected += 1;
            else failed += 1;
          }
        })
      );

      const elapsedMs = performance.now() - t0;
      const resources = resMon.stop();
      const after = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const completed = after.counters.completedAudits - before.counters.completedAudits;
      singleResult = {
        endpoint: 'POST /api/v1/audit',
        ...computeThroughputMetrics({
          requestedCalls: singleCalls,
          attemptedCalls: singleCalls,
          admittedCalls: completed,
          completedAudits: completed,
          rejectedCount: rejected,
          failureCount: failed,
          duplicateCacheHits:
            after.counters.duplicateReusedCount - before.counters.duplicateReusedCount,
          statusCounts: {
            PASS: after.counters.passCount - before.counters.passCount,
            FAIL: after.counters.failCount - before.counters.failCount,
            REVIEW: after.counters.reviewCount - before.counters.reviewCount,
          },
          elapsedMs,
        }),
        latencyMs: {
          endToEndHttp: e2e.summarize(),
          queueWait: after.latencyMs.queueWait,
          engineProcessing: after.latencyMs.engineProcessing,
        },
        resources,
      };
    }

    // 1B. Batch POST /api/v1/audit/batch
    {
      const before = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const batchHttpLat = createLatencyRecorder({ maxExactSamples: 5000, seed });
      const resMon = createResourceMonitor();
      const numBatches = Math.ceil(batchCalls / batchSize);
      const t0 = performance.now();
      let bIdx = 0;
      let rejectedItems = 0;
      let failedItems = 0;
      let itemOffset = 0;

      const batchTasks = [];
      for (let b = 0; b < numBatches; b += 1) {
        const countInBatch = Math.min(batchSize, batchCalls - itemOffset);
        const batchPayload = [];
        for (let i = 0; i < countInBatch; i += 1) {
          batchPayload.push(
            buildBenchmarkCall(itemOffset + i, { seed, prefix: 'HTTP-BATCH' })
          );
        }
        itemOffset += countInBatch;
        batchTasks.push(batchPayload);
      }

      await Promise.all(
        Array.from({ length: 4 }, async () => {
          while (true) {
            const cur = bIdx++;
            if (cur >= batchTasks.length) return;
            const r = await sendBatchAuditHttp(instance.baseUrl, batchTasks[cur]);
            if (r.httpStatus === 200) {
              batchHttpLat.record(r.requestLatencyMs);
              for (const item of r.body.results || []) {
                if (item.error?.code === 'AUDIT_QUEUE_OVERLOADED') rejectedItems += 1;
                else if (item.outcome === 'FAILED') failedItems += 1;
              }
            } else if (r.httpStatus === 503) {
              rejectedItems += batchTasks[cur].length;
            } else {
              failedItems += batchTasks[cur].length;
            }
          }
        })
      );

      const elapsedMs = performance.now() - t0;
      const resources = resMon.stop();
      const after = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const completed = after.counters.completedAudits - before.counters.completedAudits;
      batchResult = {
        endpoint: 'POST /api/v1/audit/batch',
        batchSize,
        batchesSubmitted: numBatches,
        ...computeThroughputMetrics({
          requestedCalls: batchCalls,
          attemptedCalls: batchCalls,
          admittedCalls: completed,
          completedAudits: completed,
          rejectedCount: rejectedItems,
          failureCount: failedItems,
          duplicateCacheHits:
            after.counters.duplicateReusedCount - before.counters.duplicateReusedCount,
          statusCounts: {
            PASS: after.counters.passCount - before.counters.passCount,
            FAIL: after.counters.failCount - before.counters.failCount,
            REVIEW: after.counters.reviewCount - before.counters.reviewCount,
          },
          elapsedMs,
        }),
        batchRequestLatencyMs: batchHttpLat.summarize(),
        resources,
      };
    }

    // 1C. Mixed single + batch concurrent traffic
    {
      const before = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const t0 = performance.now();
      let rejected = 0;
      let failed = 0;

      const singleWork = (async () => {
        let i = 0;
        await Promise.all(
          Array.from({ length: 5 }, async () => {
            while (true) {
              const cur = i++;
              if (cur >= mixedSingleCalls) return;
              const r = await sendSingleAuditHttp(
                instance.baseUrl,
                buildBenchmarkCall(cur, { seed, prefix: 'HTTP-MIX-S' })
              );
              if (r.httpStatus === 503) rejected += 1;
              else if (r.httpStatus !== 200) failed += 1;
            }
          })
        );
      })();

      const batchWork = (async () => {
        const mixedBatchCount = Math.ceil(mixedBatchCalls / batchSize);
        let offset = 0;
        for (let b = 0; b < mixedBatchCount; b += 1) {
          const cnt = Math.min(batchSize, mixedBatchCalls - offset);
          const calls = [];
          for (let j = 0; j < cnt; j += 1) {
            calls.push(
              buildBenchmarkCall(offset + j, { seed, prefix: 'HTTP-MIX-B' })
            );
          }
          offset += cnt;
          const r = await sendBatchAuditHttp(instance.baseUrl, calls);
          if (r.httpStatus !== 200) failed += cnt;
        }
      })();

      await Promise.all([singleWork, batchWork]);
      const elapsedMs = performance.now() - t0;
      const after = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const completed = after.counters.completedAudits - before.counters.completedAudits;
      mixedResult = {
        endpoint: 'MIXED single + batch',
        totalRequestedCalls: mixedSingleCalls + mixedBatchCalls,
        ...computeThroughputMetrics({
          requestedCalls: mixedSingleCalls + mixedBatchCalls,
          attemptedCalls: mixedSingleCalls + mixedBatchCalls,
          admittedCalls: completed,
          completedAudits: completed,
          rejectedCount: rejected,
          failureCount: failed,
          duplicateCacheHits:
            after.counters.duplicateReusedCount - before.counters.duplicateReusedCount,
          statusCounts: {
            PASS: after.counters.passCount - before.counters.passCount,
            FAIL: after.counters.failCount - before.counters.failCount,
            REVIEW: after.counters.reviewCount - before.counters.reviewCount,
          },
          elapsedMs,
        }),
        peakObservedConcurrency: after.concurrency.peakObservedConcurrency,
      };
    }

    // 1D. Concurrent duplicate request scenario (idempotency reuse separated)
    {
      const before = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const dupPayload = buildBenchmarkCall(777, { seed, prefix: 'HTTP-DUP' });
      const e2e = createLatencyRecorder({ maxExactSamples: 1000, seed });
      const t0 = performance.now();

      const responses = await Promise.all(
        Array.from({ length: duplicateConcurrentCallers }, () =>
          sendSingleAuditHttp(instance.baseUrl, dupPayload, {
            idempotencyKey: `dup-key-${seed}-777`,
          })
        )
      );
      const elapsedMs = performance.now() - t0;
      for (const r of responses) {
        if (r.httpStatus === 200) e2e.record(r.requestLatencyMs);
      }

      const after = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const newExecuted = after.counters.completedAudits - before.counters.completedAudits;
      const duplicateReused =
        after.counters.duplicateReusedCount - before.counters.duplicateReusedCount;
      const distinctAuditIds = new Set(responses.map((r) => r.body?.auditId).filter(Boolean));

      duplicateResult = {
        scenario: 'concurrent_duplicate_requests',
        concurrentCallers: duplicateConcurrentCallers,
        newExecutedAudits: newExecuted,
        duplicateCacheHits: duplicateReused,
        distinctAuditIdsReturned: distinctAuditIds.size,
        elapsedMs: Number(elapsedMs.toFixed(3)),
        allCoalescedToSingleAuditId: distinctAuditIds.size === 1 && newExecuted === 1,
        requestLatencyMs: e2e.summarize(),
      };
    }
  } finally {
    await instance.close();
  }

  // 2. Explicit Queue Saturation, HTTP 503 Backpressure & Recovery Test
  // Inject a deterministic controlled 25ms async work step inside auditRunner so
  // bounded queue capacity cleanly saturates under finite burst load.
  let backpressureResult;
  {
    const maxConcurrency = 2;
    const maxPending = 4;
    const totalBurst = 24;
    const { auditCall } = await import('../src/engine/auditor.js');

    const bpInstance = await startIsolatedServer(
      {
        AUDIT_CONCURRENCY: String(maxConcurrency),
        MAX_PENDING_AUDITS: String(maxPending),
        LOG_LEVEL: logLevel,
      },
      {
        auditRunner: async (callInput, opts) => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return auditCall(callInput, opts);
        },
      }
    );

    try {
      const burstStart = performance.now();
      const burstResponses = await Promise.all(
        Array.from({ length: totalBurst }, (_, idx) =>
          sendSingleAuditHttp(
            bpInstance.baseUrl,
            buildBenchmarkCall(idx, { seed, prefix: 'HTTP-BP-BURST' })
          )
        )
      );
      const burstElapsedMs = performance.now() - burstStart;

      // Also verify /health remained valid and recovery succeeds post-burst
      const healthRes = await fetch(`${bpInstance.baseUrl}/health`);
      const healthBody = await healthRes.json();
      const recoveryRes = await sendSingleAuditHttp(
        bpInstance.baseUrl,
        buildBenchmarkCall(9999, { seed, prefix: 'HTTP-BP-RECOVER' })
      );

      const snap = bpInstance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const ok200 = burstResponses.filter((r) => r.httpStatus === 200).length;
      const rejected503 = burstResponses.filter(
        (r) => r.httpStatus === 503 && r.body?.error?.code === 'AUDIT_QUEUE_OVERLOADED'
      ).length;
      const otherStatus = burstResponses.length - ok200 - rejected503;

      backpressureResult = {
        configuredConcurrency: maxConcurrency,
        configuredMaxPending: maxPending,
        artificialWorkDelayMs: 25,
        burstSubmitted: totalBurst,
        burstElapsedMs: Number(burstElapsedMs.toFixed(3)),
        accepted200: ok200,
        rejected503Overload: rejected503,
        unexpectedResponses: otherStatus,
        metricsCompletedAudits: snap.counters.completedAudits,
        metricsOverloadRejections: snap.counters.overloadRejectionCount,
        peakObservedConcurrency: snap.concurrency.peakObservedConcurrency,
        boundedActiveInvariantMet: snap.concurrency.peakObservedConcurrency <= maxConcurrency,
        healthStatusPostBurst: healthRes.status,
        healthStatePostBurst: healthBody,
        recoveredPostOverload200: recoveryRes.httpStatus === 200,
      };
    } finally {
      await bpInstance.close();
    }
  }

  return {
    singleEndpoint: singleResult,
    batchEndpoint: batchResult,
    mixedEndpoint: mixedResult,
    concurrentDuplicates: duplicateResult,
    queueSaturationBackpressure: backpressureResult,
  };
}

/**
 * Controlled open-loop arrival-rate test over HTTP (distinguished from closed-loop tests).
 * Note: Short observation windows demonstrate local arrival pacing behavior, not 24h endurance.
 */
export async function runSustainedArrivalRateBenchmark({
  rates = [
    { label: 'target_100k_day_avg', targetRatePerSec: 1.16, durationMs: 3500 },
    { label: 'tenfold_1m_day_avg', targetRatePerSec: 11.57, durationMs: 3500 },
    { label: 'illustrative_burst', targetRatePerSec: 25, durationMs: 3000 },
    { label: 'saturation_discovery_offer', targetRatePerSec: 250, durationMs: 2000 },
  ],
  concurrency = 5,
  maxPending = 50,
  seed = DEFAULT_WORKLOAD_SEED,
  logLevel = 'warn',
} = {}) {
  const results = [];

  for (const scenario of rates) {
    const instance = await startIsolatedServer({
      AUDIT_CONCURRENCY: String(concurrency),
      MAX_PENDING_AUDITS: String(maxPending),
      LOG_LEVEL: logLevel,
    });

    try {
      // Short warm-up
      for (let w = 0; w < 10; w += 1) {
        await sendSingleAuditHttp(
          instance.baseUrl,
          buildBenchmarkCall(w, { seed, prefix: 'ARR-WARM' })
        );
      }

      const before = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();
      const e2e = createLatencyRecorder({ maxExactSamples: 10000, seed });
      const resMon = createResourceMonitor();
      const intervalMs = 1000 / scenario.targetRatePerSec;
      const scheduledTotal = Math.max(1, Math.round((scenario.durationMs / 1000) * scenario.targetRatePerSec));

      let peakObservedPending = 0;
      let rejectedCount = 0;
      let failureCount = 0;
      const inflight = [];

      const startTime = performance.now();
      for (let i = 0; i < scheduledTotal; i += 1) {
        const targetAt = startTime + i * intervalMs;
        const waitMs = targetAt - performance.now();
        if (waitMs > 1) {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }

        const qState = instance.app.locals.voiceguard.batchProcessor.getState();
        if (qState.pendingOperations > peakObservedPending) {
          peakObservedPending = qState.pendingOperations;
        }

        const payload = buildBenchmarkCall(i, {
          seed,
          prefix: `ARR-${scenario.label}`,
        });
        const p = sendSingleAuditHttp(instance.baseUrl, payload)
          .then((res) => {
            if (res.httpStatus === 200) e2e.record(res.requestLatencyMs);
            else if (res.httpStatus === 503) rejectedCount += 1;
            else failureCount += 1;
          })
          .catch(() => {
            failureCount += 1;
          });
        inflight.push(p);
      }
      const offerWindowElapsedMs = performance.now() - startTime;
      await Promise.all(inflight);
      const totalDrainElapsedMs = performance.now() - startTime;
      const resources = resMon.stop();
      const after = instance.app.locals.voiceguard.auditService.getMetricsSnapshot();

      const completed = after.counters.completedAudits - before.counters.completedAudits;
      const offeredRatePerSec = Number(
        (scheduledTotal / (offerWindowElapsedMs / 1000)).toFixed(2)
      );
      const acceptedRatePerSec = Number(
        (completed / (offerWindowElapsedMs / 1000)).toFixed(2)
      );

      results.push({
        label: scenario.label,
        windowType: 'short_open_loop_pacing_window',
        targetRatePerSec: scenario.targetRatePerSec,
        configuredDurationMs: scenario.durationMs,
        scheduledRequests: scheduledTotal,
        offerWindowElapsedMs: Number(offerWindowElapsedMs.toFixed(3)),
        totalDrainElapsedMs: Number(totalDrainElapsedMs.toFixed(3)),
        actualOfferedRatePerSec: offeredRatePerSec,
        actualAcceptedRatePerSec: acceptedRatePerSec,
        completedAudits: completed,
        completedThroughputCallsPerSec: Number(
          (completed / (totalDrainElapsedMs / 1000)).toFixed(2)
        ),
        rejectedCount,
        failureCount,
        peakObservedQueueLength: peakObservedPending,
        peakObservedConcurrency: after.concurrency.peakObservedConcurrency,
        latencyMs: {
          endToEndHttp: e2e.summarize(),
          queueWait: after.latencyMs.queueWait,
          engineProcessing: after.latencyMs.engineProcessing,
        },
        resources,
      });
    } finally {
      await instance.close();
    }
  }

  return results;
}

export async function runFullHttpBenchmarkSuite({ save = false } = {}) {
  const concurrencyComparison = await runConcurrencyComparison();
  const endpointAndBackpressure = await runHttpEndpointAndBackpressureBenchmark();
  const sustainedArrivalRates = await runSustainedArrivalRateBenchmark();

  const report = {
    benchmarkType: 'LEVEL_C_REST_API_AND_SCHEDULER',
    generatedAt: new Date().toISOString(),
    environment: getEnvironmentSnapshot(),
    seed: DEFAULT_WORKLOAD_SEED,
    logLevel: 'warn',
    concurrencyComparison,
    endpointAndBackpressure,
    sustainedArrivalRates,
    limitations: [
      'Local loopback HTTP tests execute in a single Node.js process without TLS termination or cross-instance load balancing.',
      'Open-loop arrival windows run for 2–3.5 seconds locally and demonstrate pacing behavior rather than 24-hour endurance.',
    ],
  };

  if (save) {
    const savedPath = await writeSanitizedJsonArtifact(
      path.resolve('reports/benchmark-http.json'),
      report
    );
    report.savedArtifactPath = savedPath;
  }

  return report;
}

const isCliEntry =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isCliEntry) {
  const save = process.argv.includes('--save');
  const report = await runFullHttpBenchmarkSuite({ save });
  console.log(JSON.stringify(report, null, 2));
}
