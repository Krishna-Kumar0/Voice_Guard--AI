import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// Set benchmark default LOG_LEVEL before importing application logger singletons unless caller specified one.
if (!process.env.LOG_LEVEL) {
  process.env.LOG_LEVEL = 'warn';
}

const { config } = await import('../src/config.js');
const { auditCall } = await import('../src/engine/auditor.js');
const { evaluateDeterministicRules, loadPolicyCatalogue } = await import(
  '../src/engine/ruleEngine.js'
);
const { parseCall } = await import('../src/schemas/call.schema.js');
const { createAuditStore } = await import('../src/services/auditStore.js');

import {
  computeThroughputMetrics,
  createLatencyRecorder,
  createResourceMonitor,
  getEnvironmentSnapshot,
  medianOfNumbers,
  writeSanitizedJsonArtifact,
} from './benchmarkUtils.js';
const {
  buildBenchmarkCall,
  buildLongConversationCall,
  DEFAULT_WORKLOAD_SEED,
  getWorkloadMetadataSummary,
  streamBenchmarkCalls,
} = await import('./generateDataset.js');

const execFileAsync = promisify(execFile);

/**
 * Measures Level A (Deterministic Engine direct) across `calls` calls using streaming generation.
 */
export async function runLevelADeterministicBenchmark({
  calls = 1000,
  warmup = 100,
  repeats = 3,
  seed = DEFAULT_WORKLOAD_SEED,
} = {}) {
  const catalogue = loadPolicyCatalogue();

  // Measure cold-start first call separately before warmup
  const coldCall = buildBenchmarkCall(0, { seed, prefix: 'LA-COLD' });
  const coldStart = performance.now();
  evaluateDeterministicRules(coldCall, { policyCatalogue: catalogue });
  const coldFirstCallMs = Number((performance.now() - coldStart).toFixed(3));

  // Warmup pass for JIT optimization
  for (let w = 0; w < warmup; w += 1) {
    evaluateDeterministicRules(buildBenchmarkCall(w, { seed, prefix: 'LA-WARM' }), {
      policyCatalogue: catalogue,
    });
  }

  const runs = [];
  for (let r = 0; r < repeats; r += 1) {
    const latency = createLatencyRecorder({ maxExactSamples: 100000, seed: seed + r });
    const resMon = createResourceMonitor();
    let completed = 0;
    let findingsCount = 0;
    let uncertainCount = 0;
    let cleanCount = 0;

    const t0 = performance.now();
    for (const call of streamBenchmarkCalls({
      count: calls,
      seed,
      startIndex: r * calls,
      prefix: `LA-R${r + 1}`,
    })) {
      const c0 = performance.now();
      const res = evaluateDeterministicRules(call, { policyCatalogue: catalogue });
      const c1 = performance.now();
      latency.record(c1 - c0);
      completed += 1;
      if (res.violations.length > 0) findingsCount += 1;
      else if (res.reviewCandidates.length > 0) uncertainCount += 1;
      else cleanCount += 1;
    }
    const elapsedMs = performance.now() - t0;
    // Allow one event-loop turn after timing stops so Node updates eventLoopUtilization/delay histograms
    await new Promise((resolve) => setImmediate(resolve));
    const resources = resMon.stop();
    const throughput = computeThroughputMetrics({
      requestedCalls: calls,
      attemptedCalls: calls,
      admittedCalls: calls,
      completedAudits: completed,
      rejectedCount: 0,
      failureCount: 0,
      statusCounts: { PASS: 0, FAIL: findingsCount, REVIEW: cleanCount + uncertainCount },
      elapsedMs,
    });

    runs.push({
      runIndex: r + 1,
      ...throughput,
      outcomeBreakdown: {
        findingsDetected: findingsCount,
        uncertainReviewNeeded: uncertainCount,
        noFindings: cleanCount,
      },
      latencyMs: latency.summarize(),
      resources,
    });
  }

  return {
    level: 'LEVEL_A_DETERMINISTIC_ENGINE',
    auditScopeNote:
      'Deterministic rule engine + structured-state verification only (no decision engine, 14-invariant check, or semantic evaluation). In metrics fields, FAIL/REVIEW slots count raw rule/state findingsDetected vs uncertain/noFindings rather than full audit verdicts.',
    warmupCalls: warmup,
    repeats,
    coldFirstCallMs,
    medianThroughputCallsPerSec: medianOfNumbers(runs.map((r) => r.throughputCallsPerSec)),
    medianP50Ms: medianOfNumbers(runs.map((r) => r.latencyMs.p50Ms)),
    medianP95Ms: medianOfNumbers(runs.map((r) => r.latencyMs.p95Ms)),
    medianP99Ms: medianOfNumbers(runs.map((r) => r.latencyMs.p99Ms)),
    runs,
  };
}

/**
 * Measures Level B (Complete Offline Audit Pipeline: auditCall + decision + 14 invariants + report schema).
 */
export async function runLevelBOfflinePipelineBenchmark({
  calls = 1000,
  warmup = 100,
  repeats = 3,
  seed = DEFAULT_WORKLOAD_SEED,
} = {}) {
  const catalogue = loadPolicyCatalogue();

  // Separate cold-start measurement on first call
  const coldCall = buildBenchmarkCall(0, { seed, prefix: 'LB-COLD' });
  const coldStart = performance.now();
  await auditCall(coldCall, { mode: 'offline', policyCatalogue: catalogue });
  const coldFirstCallMs = Number((performance.now() - coldStart).toFixed(3));

  // Warmup pass
  for (let w = 0; w < warmup; w += 1) {
    await auditCall(buildBenchmarkCall(w, { seed, prefix: 'LB-WARM' }), {
      mode: 'offline',
      policyCatalogue: catalogue,
    });
  }

  const runs = [];
  for (let r = 0; r < repeats; r += 1) {
    const latency = createLatencyRecorder({ maxExactSamples: 100000, seed: seed + r });
    const resMon = createResourceMonitor();
    let completed = 0;
    let failed = 0;
    const statusCounts = { PASS: 0, FAIL: 0, REVIEW: 0 };
    let semanticUnavailableCount = 0;

    const t0 = performance.now();
    for (const call of streamBenchmarkCalls({
      count: calls,
      seed,
      startIndex: r * calls,
      prefix: `LB-R${r + 1}`,
    })) {
      const c0 = performance.now();
      try {
        const report = await auditCall(call, {
          mode: 'offline',
          policyCatalogue: catalogue,
        });
        const c1 = performance.now();
        latency.record(c1 - c0);
        completed += 1;
        statusCounts[report.status] = (statusCounts[report.status] || 0) + 1;
        if (report.evaluationCoverage?.semanticEvaluation === 'UNAVAILABLE') {
          semanticUnavailableCount += 1;
        }
      } catch {
        failed += 1;
      }
    }
    const elapsedMs = performance.now() - t0;
    // Allow one event-loop turn after timing stops so Node updates eventLoopUtilization/delay histograms
    await new Promise((resolve) => setImmediate(resolve));
    const resources = resMon.stop();
    const throughput = computeThroughputMetrics({
      requestedCalls: calls,
      attemptedCalls: calls,
      admittedCalls: calls,
      completedAudits: completed,
      rejectedCount: 0,
      failureCount: failed,
      statusCounts,
      elapsedMs,
    });

    runs.push({
      runIndex: r + 1,
      ...throughput,
      semanticUnavailableCount,
      latencyMs: latency.summarize(),
      resources,
    });
  }

  return {
    level: 'LEVEL_B_COMPLETE_OFFLINE_PIPELINE',
    evaluationMode: 'offline',
    benchmarkLogLevel: config.LOG_LEVEL,
    warmupCalls: warmup,
    repeats,
    coldFirstCallMs,
    medianThroughputCallsPerSec: medianOfNumbers(runs.map((r) => r.throughputCallsPerSec)),
    medianElapsedMs: medianOfNumbers(runs.map((r) => r.elapsedMs)),
    medianP50Ms: medianOfNumbers(runs.map((r) => r.latencyMs.p50Ms)),
    medianP95Ms: medianOfNumbers(runs.map((r) => r.latencyMs.p95Ms)),
    medianP99Ms: medianOfNumbers(runs.map((r) => r.latencyMs.p99Ms)),
    runs,
  };
}

/**
 * Benchmarks transcript length scaling & near-max worst-case obfuscated inputs.
 */
export async function runWorstCaseAndLengthBenchmark({ seed = DEFAULT_WORKLOAD_SEED } = {}) {
  const catalogue = loadPolicyCatalogue();
  const profiles = [
    { name: 'short_4_turns', turns: 4, events: 2, obfuscated: false, iterations: 400 },
    { name: 'medium_16_turns', turns: 16, events: 4, obfuscated: false, iterations: 300 },
    { name: 'long_60_turns', turns: 60, events: 15, obfuscated: false, iterations: 150 },
    { name: 'near_max_180_turns_100_events', turns: 180, events: 100, obfuscated: false, iterations: 50 },
    { name: 'near_max_180_turns_obfuscated', turns: 180, events: 100, obfuscated: true, iterations: 50 },
  ];

  // Warmup
  const warmCall = buildLongConversationCall({ turns: 20, events: 5 });
  for (let i = 0; i < 20; i += 1) {
    await auditCall(warmCall, { mode: 'offline', policyCatalogue: catalogue });
  }

  const results = [];
  for (const prof of profiles) {
    const latency = createLatencyRecorder({ maxExactSamples: 5000, seed });
    const resMon = createResourceMonitor();
    const baseTemplate = buildLongConversationCall({
      callId: `WC-${prof.name}`,
      turns: prof.turns,
      events: prof.events,
      obfuscated: prof.obfuscated,
      multiPolicy: true,
    });
    const totalChars = baseTemplate.transcript.reduce((acc, t) => acc + t.text.length, 0);

    let lastReport = null;
    const t0 = performance.now();
    for (let i = 0; i < prof.iterations; i += 1) {
      const sample = { ...baseTemplate, callId: `WC-${prof.name}-${i}` };
      const s0 = performance.now();
      lastReport = await auditCall(sample, {
        mode: 'offline',
        policyCatalogue: catalogue,
      });
      latency.record(performance.now() - s0);
    }
    const elapsedMs = performance.now() - t0;
    // Allow one event-loop turn after timing stops so Node updates eventLoopUtilization/delay histograms
    await new Promise((resolve) => setImmediate(resolve));
    const resources = resMon.stop();

    results.push({
      profile: prof.name,
      turns: prof.turns,
      events: prof.events,
      totalTranscriptChars: totalChars,
      obfuscated: prof.obfuscated,
      iterations: prof.iterations,
      sampleStatus: lastReport?.status,
      sampleViolationsDetected: lastReport?.violations?.length || 0,
      throughputCallsPerSec: Number(
        (prof.iterations / (elapsedMs / 1000)).toFixed(2)
      ),
      elapsedMs: Number(elapsedMs.toFixed(3)),
      latencyMs: latency.summarize(),
      resources,
    });
  }

  return results;
}

/**
 * Benchmarks direct audit vs. bounded memory store vs. JSONL persistence vs. compaction vs. duplicate reuse.
 */
export async function runStorageBenchmark({ calls = 1000, seed = DEFAULT_WORKLOAD_SEED } = {}) {
  const catalogue = loadPolicyCatalogue();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vg-bench-store-'));

  try {
    // 1. Direct pipeline without store (1000 calls)
    const directLat = createLatencyRecorder({ maxExactSamples: 5000, seed });
    const tDirect = performance.now();
    for (const call of streamBenchmarkCalls({ count: calls, seed, prefix: 'ST-DIRECT' })) {
      const s0 = performance.now();
      await auditCall(call, { mode: 'offline', policyCatalogue: catalogue });
      directLat.record(performance.now() - s0);
    }
    const directElapsedMs = performance.now() - tDirect;

    // 2. Bounded in-memory store with retention eviction pressure (6000 records into maxRecords=5000)
    const memStore = createAuditStore({ maxRecords: 5000, persistPath: null });
    const evictCalls = 6000;
    const memLat = createLatencyRecorder({ maxExactSamples: 10000, seed });
    const tMem = performance.now();
    for (const call of streamBenchmarkCalls({ count: evictCalls, seed, prefix: 'ST-MEM' })) {
      const s0 = performance.now();
      const report = await auditCall(call, { mode: 'offline', policyCatalogue: catalogue });
      await memStore.saveReport(report, { keys: [`idemp:${call.callId}`], payloadHash: `h:${call.callId}` });
      memLat.record(performance.now() - s0);
    }
    const memElapsedMs = performance.now() - tMem;

    // 3. JSONL append persistence (no compaction, maxRecords=5000, 1000 calls)
    const appendFile = path.join(tempDir, 'append-only.jsonl');
    const appendStore = createAuditStore({ maxRecords: 5000, persistPath: appendFile });
    const appendLat = createLatencyRecorder({ maxExactSamples: 5000, seed });
    const tAppend = performance.now();
    for (const call of streamBenchmarkCalls({ count: calls, seed, prefix: 'ST-APP' })) {
      const s0 = performance.now();
      const report = await auditCall(call, { mode: 'offline', policyCatalogue: catalogue });
      await appendStore.saveReport(report, { keys: [`idemp:${call.callId}`], payloadHash: `h:${call.callId}` });
      appendLat.record(performance.now() - s0);
    }
    const tFlushStart = performance.now();
    await appendStore.flush();
    const appendFlushMs = Number((performance.now() - tFlushStart).toFixed(3));
    const appendElapsedMs = performance.now() - tAppend;
    const appendStat = await fs.stat(appendFile);

    // 4. JSONL compaction under retention pressure (maxRecords=200, 1000 writes => triggers compaction >=400 lines)
    const compactFile = path.join(tempDir, 'compact.jsonl');
    const compactStore = createAuditStore({ maxRecords: 200, persistPath: compactFile });
    const compactLat = createLatencyRecorder({ maxExactSamples: 5000, seed });
    const tCompact = performance.now();
    for (const call of streamBenchmarkCalls({ count: calls, seed, prefix: 'ST-CMP' })) {
      const s0 = performance.now();
      const report = await auditCall(call, { mode: 'offline', policyCatalogue: catalogue });
      await compactStore.saveReport(report, { keys: [`idemp:${call.callId}`], payloadHash: `h:${call.callId}` });
      compactLat.record(performance.now() - s0);
    }
    await compactStore.flush();
    const compactElapsedMs = performance.now() - tCompact;
    const compactStat = await fs.stat(compactFile);

    // 5. Duplicate lookup reuse speed (1000 lookups on existing idempotency key)
    const dupCall = buildBenchmarkCall(0, { seed, prefix: 'ST-DUP' });
    const dupReport = await auditCall(dupCall, { mode: 'offline', policyCatalogue: catalogue });
    const initialLookup = memStore.lookupOrJoin({
      idempotencyHeaderKey: 'dup-bench-key',
      contentKey: 'dup-bench-hash',
      payloadHash: 'dup-bench-hash',
    });
    await memStore.saveReport(dupReport, {
      keys: initialLookup.keys,
      payloadHash: 'dup-bench-hash',
    });
    let dupHits = 0;
    const tDup = performance.now();
    for (let i = 0; i < calls; i += 1) {
      const hit = memStore.lookupOrJoin({
        idempotencyHeaderKey: 'dup-bench-key',
        contentKey: 'dup-bench-hash',
        payloadHash: 'dup-bench-hash',
      });
      if (hit.hit) dupHits += 1;
    }
    const dupElapsedMs = performance.now() - tDup;

    return {
      directPipelineNoStore: {
        calls,
        elapsedMs: Number(directElapsedMs.toFixed(3)),
        throughputCallsPerSec: Number((calls / (directElapsedMs / 1000)).toFixed(2)),
        latencyMs: directLat.summarize(),
      },
      boundedMemoryWithEviction: {
        callsWritten: evictCalls,
        maxRecords: 5000,
        retainedRecords: memStore.stats().storedReports,
        retentionBounded: memStore.stats().storedReports <= 5000,
        elapsedMs: Number(memElapsedMs.toFixed(3)),
        throughputCallsPerSec: Number((evictCalls / (memElapsedMs / 1000)).toFixed(2)),
        latencyMs: memLat.summarize(),
      },
      jsonlPersistenceAppend: {
        callsWritten: calls,
        retainedRecords: appendStore.stats().storedReports,
        diskBytes: appendStat.size,
        flushWaitMs: appendFlushMs,
        elapsedMs: Number(appendElapsedMs.toFixed(3)),
        throughputCallsPerSec: Number((calls / (appendElapsedMs / 1000)).toFixed(2)),
        latencyMs: appendLat.summarize(),
      },
      jsonlPersistenceWithCompaction: {
        callsWritten: calls,
        maxRecords: 200,
        retainedRecords: compactStore.stats().storedReports,
        retentionBounded: compactStore.stats().storedReports <= 200,
        compactedDiskBytes: compactStat.size,
        elapsedMs: Number(compactElapsedMs.toFixed(3)),
        throughputCallsPerSec: Number((calls / (compactElapsedMs / 1000)).toFixed(2)),
        latencyMs: compactLat.summarize(),
      },
      duplicateCacheLookupReuse: {
        lookups: calls,
        dupHits,
        elapsedMs: Number(dupElapsedMs.toFixed(3)),
        lookupsPerSec: Number((calls / (dupElapsedMs / 1000)).toFixed(2)),
      },
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * Component breakdown & LOG_LEVEL=info vs LOG_LEVEL=warn fairness measurement on 1,000 calls.
 */
export async function runBottleneckProfileAndLogComparison({
  calls = 1000,
  seed = DEFAULT_WORKLOAD_SEED,
} = {}) {
  const catalogue = loadPolicyCatalogue();
  const sampleCalls = Array.from(
    streamBenchmarkCalls({ count: calls, seed, prefix: 'PROF' })
  );

  // Warmup
  for (let i = 0; i < 50; i += 1) {
    await auditCall(sampleCalls[i], { mode: 'offline', policyCatalogue: catalogue });
  }

  // Stage 1: Input validation only
  const tParse = performance.now();
  for (const c of sampleCalls) {
    parseCall(c);
  }
  const parseOnlyMs = performance.now() - tParse;

  // Stage 2: Deterministic engine (includes parseCall inside ruleEngine)
  const tDet = performance.now();
  for (const c of sampleCalls) {
    evaluateDeterministicRules(c, { policyCatalogue: catalogue });
  }
  const detTotalMs = performance.now() - tDet;

  // Stage 3: Full offline auditCall (includes double parseCall + decision + invariants + report validation)
  const tFull = performance.now();
  for (const c of sampleCalls) {
    await auditCall(c, { mode: 'offline', policyCatalogue: catalogue });
  }
  const fullOfflineMs = performance.now() - tFull;

  // Subprocess comparison: LOG_LEVEL=info vs LOG_LEVEL=warn for 1,000 calls
  async function measureLogLevelInSubprocess(level) {
    const script = [
      "import { auditCall } from './src/engine/auditor.js';",
      "import { loadPolicyCatalogue } from './src/engine/ruleEngine.js';",
      "import { streamBenchmarkCalls } from './benchmarks/generateDataset.js';",
      'const cat = loadPolicyCatalogue();',
      'for (const c of streamBenchmarkCalls({ count: 50, seed: 20261207, prefix: "LW" })) await auditCall(c, { mode: "offline", policyCatalogue: cat });',
      'const t0 = performance.now();',
      `for (const c of streamBenchmarkCalls({ count: ${calls}, seed: 20261207, prefix: "LOG-${level}" })) await auditCall(c, { mode: "offline", policyCatalogue: cat });`,
      'const elapsedMs = performance.now() - t0;',
      'process.stderr.write(JSON.stringify({ level: "' + level + '", calls: ' + calls + ', elapsedMs: Number(elapsedMs.toFixed(3)), throughputCallsPerSec: Number((' + calls + ' / (elapsedMs / 1000)).toFixed(2)) }));',
    ].join(' ');

    const { stderr } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', script],
      {
        cwd: process.cwd(),
        env: { ...process.env, AUDIT_MODE: 'offline', LOG_LEVEL: level },
        maxBuffer: 25 * 1024 * 1024,
      }
    );
    return JSON.parse(stderr.trim().split('\n').pop());
  }

  const logInfo = await measureLogLevelInSubprocess('info');
  const logWarn = await measureLogLevelInSubprocess('warn');

  return {
    calls,
    stageBreakdownMs: {
      parseCallOnlyMs: Number(parseOnlyMs.toFixed(3)),
      deterministicEngineMs: Number(detTotalMs.toFixed(3)),
      fullOfflineAuditCallMs: Number(fullOfflineMs.toFixed(3)),
      orchestrationInvariantsAndReportSchemaDeltaMs: Number(
        Math.max(0, fullOfflineMs - detTotalMs).toFixed(3)
      ),
    },
    loggingFairnessComparison: {
      logLevelInfo: logInfo,
      logLevelWarn: logWarn,
      infoOverheadFactor:
        logWarn.elapsedMs > 0
          ? Number((logInfo.elapsedMs / logWarn.elapsedMs).toFixed(2))
          : null,
    },
  };
}

/**
 * Computes Level E historical Gemini stats + theoretical Little's Law capacity & token budgets.
 */
export function computeHistoricalAndTheoreticalAnalysis() {
  // Exact recorded observations from Phases 3, 4, and 6 (AI_AUDIT_LOG.md) + Phase 6/live verification
  const phase3SemanticOnlyRangeMs = { minMs: 3180.59, maxMs: 6276.705, sampleCount: 6 };

  const phase4FullAuditSamplesMs = [2623.621, 2118.555, 2378.103];
  const phase6FullAuditSamples = [
    { callId: 'HELD-001', durationMs: 2028.355, totalTokens: 2220 },
    { callId: 'HELD-021', durationMs: 2379.408, totalTokens: 2188 },
    { callId: 'HELD-026', durationMs: 2097.019, totalTokens: 2253 },
    { callId: 'HELD-049', durationMs: 1959.217, totalTokens: 2253 },
    { callId: 'HELD-046', durationMs: 2210.988, totalTokens: 2331 },
    { callId: 'HELD-047', durationMs: 2747.762, totalTokens: 2898 },
  ];

  const comparableFullDurations = [
    ...phase4FullAuditSamplesMs,
    ...phase6FullAuditSamples.map((s) => s.durationMs),
  ].sort((a, b) => a - b);

  const fullMeanMs =
    comparableFullDurations.reduce((a, b) => a + b, 0) / comparableFullDurations.length;

  const tokenSamples = phase6FullAuditSamples.map((s) => s.totalTokens);
  const avgTokensPerCall =
    tokenSamples.reduce((a, b) => a + b, 0) / tokenSamples.length;
  // Phase 6/7 check on CALL-SYN-005 also captured input/output split: prompt=2249, candidates=162 (total=2411, ~93.3% input / 6.7% output)
  const observedInputShare = Number((2249 / 2411).toFixed(4));
  const observedOutputShare = Number((162 / 2411).toFixed(4));

  const arrivalRate100k = 100000 / 86400; // ~1.157407 req/s
  const arrivalRate1m = 1000000 / 86400; // ~11.574074 req/s

  const serviceTimesSec = [2, 4, 6];
  const capacityMatrix = serviceTimesSec.map((sec) => {
    const raw100k = arrivalRate100k * sec;
    const raw1m = arrivalRate1m * sec;
    return {
      serviceTimeSec: sec,
      scale100kDaily: {
        avgArrivalRatePerSec: Number(arrivalRate100k.toFixed(4)),
        avgConcurrentOpsExact: Number(raw100k.toFixed(2)),
        recommendedConcurrencyAt75PctUtilization: Math.ceil(raw100k / 0.75),
      },
      scale1mDaily: {
        avgArrivalRatePerSec: Number(arrivalRate1m.toFixed(4)),
        avgConcurrentOpsExact: Number(raw1m.toFixed(2)),
        recommendedConcurrencyAt75PctUtilization: Math.ceil(raw1m / 0.75),
      },
    };
  });

  return {
    levelEHistoricalLiveObservations: {
      model: 'gemini-3.1-flash-lite',
      sampleSizeWarning:
        'Very small sample sizes (n=6 semantic-only Phase 3, n=9 complete-audit Phase 4+6); unsuitable for claiming production P99 latency.',
      phase3SemanticOnlyRangeMs,
      comparableCompleteAuditStatsMs: {
        sampleCount: comparableFullDurations.length,
        minMs: Number(comparableFullDurations[0].toFixed(3)),
        meanMs: Number(fullMeanMs.toFixed(3)),
        medianMs: medianOfNumbers(comparableFullDurations),
        maxMs: Number(
          comparableFullDurations[comparableFullDurations.length - 1].toFixed(3)
        ),
      },
    },
    theoreticalLiveConcurrencyCapacity: {
      formula: 'Required concurrent operations ~= arrival_rate (calls/sec) * service_time (sec)',
      utilizationTargetNote:
        'Sizing at 70-80% target utilization provides headroom for arrival bursts, retries, and network jitter; default AUDIT_CONCURRENCY=5 is insufficient for 100k/day at 6s latency or 1M/day at any live latency.',
      scenarios: capacityMatrix,
    },
    estimatedTokenBudgetDerivedFromSmallSample: {
      disclaimer:
        'Illustrative estimates extrapolated from 6 Phase 6 complete-audit calls and 1 split prompt/output observation; actual production costs and provider RPM/TPM quotas must be verified directly with Google Gemini account limits.',
      sampledCalls: phase6FullAuditSamples.length,
      avgTokensPerCall: Number(avgTokensPerCall.toFixed(1)),
      minTokensObserved: Math.min(...tokenSamples),
      maxTokensObserved: Math.max(...tokenSamples),
      observedInputOutputRatioFromSplitSample: {
        inputShare: observedInputShare,
        outputShare: observedOutputShare,
      },
      scale100kDaily: {
        avgRequestsPerMinute: Number((100000 / 1440).toFixed(2)),
        estimatedTokensPerDay: Math.round(avgTokensPerCall * 100000),
        estimatedAvgTokensPerMinute: Math.round((avgTokensPerCall * 100000) / 1440),
      },
      scale1mDaily: {
        avgRequestsPerMinute: Number((1000000 / 1440).toFixed(2)),
        estimatedTokensPerDay: Math.round(avgTokensPerCall * 1000000),
        estimatedAvgTokensPerMinute: Math.round((avgTokensPerCall * 1000000) / 1440),
      },
    },
  };
}

function parseCliArgs(argv) {
  const opts = {
    calls: 1000,
    repeats: null,
    warmup: 100,
    seed: DEFAULT_WORKLOAD_SEED,
    suite: 'default',
    save: false,
  };

  for (const arg of argv) {
    if (arg.startsWith('--calls=')) opts.calls = Number(arg.split('=')[1]);
    else if (arg.startsWith('--repeats=')) opts.repeats = Number(arg.split('=')[1]);
    else if (arg.startsWith('--warmup=')) opts.warmup = Number(arg.split('=')[1]);
    else if (arg.startsWith('--seed=')) opts.seed = Number(arg.split('=')[1]);
    else if (arg.startsWith('--suite=')) opts.suite = arg.split('=')[1];
    else if (arg === '--save') opts.save = true;
  }

  if (opts.repeats === null) {
    opts.repeats = opts.calls <= 10000 ? 3 : opts.calls <= 100000 ? 1 : 1;
  }
  return opts;
}

const isCliEntry =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isCliEntry) {
  const opts = parseCliArgs(process.argv.slice(2));
  const env = getEnvironmentSnapshot();

  if (opts.suite === 'storage') {
    const storage = await runStorageBenchmark({ calls: opts.calls, seed: opts.seed });
    console.log(JSON.stringify({ environment: env, seed: opts.seed, storage }, null, 2));
    process.exit(0);
  }

  if (opts.suite === 'worstcase') {
    const worstCase = await runWorstCaseAndLengthBenchmark({ seed: opts.seed });
    console.log(JSON.stringify({ environment: env, seed: opts.seed, worstCase }, null, 2));
    process.exit(0);
  }

  if (opts.suite === 'profile') {
    const profile = await runBottleneckProfileAndLogComparison({
      calls: opts.calls,
      seed: opts.seed,
    });
    console.log(JSON.stringify({ environment: env, seed: opts.seed, profile }, null, 2));
    process.exit(0);
  }

  if (opts.suite === 'capacity') {
    const analysis = computeHistoricalAndTheoreticalAnalysis();
    console.log(JSON.stringify({ environment: env, analysis }, null, 2));
    process.exit(0);
  }

  // Default / Offline single-scale run (`npm run benchmark` or `npm run benchmark -- --calls=N`)
  const levelA = await runLevelADeterministicBenchmark({
    calls: opts.calls,
    warmup: opts.warmup,
    repeats: opts.repeats,
    seed: opts.seed,
  });

  const levelB = await runLevelBOfflinePipelineBenchmark({
    calls: opts.calls,
    warmup: opts.warmup,
    repeats: opts.repeats,
    seed: opts.seed,
  });

  const output = {
    benchmarkType: 'VOICEGUARD_OFFLINE_BENCHMARK',
    generatedAt: new Date().toISOString(),
    command: `node benchmarks/benchmark.js --calls=${opts.calls} --repeats=${opts.repeats} --warmup=${opts.warmup} --seed=${opts.seed}`,
    environment: env,
    benchmarkLogLevel: config.LOG_LEVEL,
    workload: getWorkloadMetadataSummary(opts.calls, opts.seed),
    levelADeterministic: levelA,
    levelBOfflinePipeline: levelB,
  };

  if (opts.save) {
    output.savedArtifactPath = await writeSanitizedJsonArtifact(
      path.resolve(`reports/benchmark-offline-${opts.calls}.json`),
      output
    );
  }

  console.log(JSON.stringify(output, null, 2));
}
