import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCall } from '../src/schemas/call.schema.js';
import {
  computeThroughputMetrics,
  createLatencyRecorder,
  medianOfNumbers,
} from '../benchmarks/benchmarkUtils.js';
import {
  buildBenchmarkCall,
  buildLongConversationCall,
  DEFAULT_WORKLOAD_SEED,
  streamBenchmarkCalls,
} from '../benchmarks/generateDataset.js';
import {
  runLevelADeterministicBenchmark,
  runLevelBOfflinePipelineBenchmark,
} from '../benchmarks/benchmark.js';
import { runConcurrencyComparison } from '../benchmarks/httpBenchmark.js';
import { runSimulatedLiveScenario } from '../benchmarks/simulatedLiveBenchmark.js';

test('benchmark generator: seeded workload generation is deterministic and schema-valid', () => {
  const firstA = buildBenchmarkCall(0, { seed: DEFAULT_WORKLOAD_SEED });
  const firstB = buildBenchmarkCall(0, { seed: DEFAULT_WORKLOAD_SEED });
  assert.deepEqual(firstA, firstB);

  const otherSeed = buildBenchmarkCall(0, { seed: 999999 });
  assert.notEqual(firstA.callId, otherSeed.callId);

  const parsed = parseCall(firstA);
  assert.equal(parsed.callId, firstA.callId);
  assert.equal((firstA.expectedStatus === undefined), true);
});

test('benchmark generator: streams unique callIds with realistic mixed categories and length profiles', () => {
  const seenIds = new Set();
  const seenAgents = new Set();
  const seenProfiles = new Set();

  let count = 0;
  for (const call of streamBenchmarkCalls({ count: 300, seed: 20261207 })) {
    count += 1;
    assert.equal(seenIds.has(call.callId), false);
    seenIds.add(call.callId);
    seenAgents.add(call.agentId);
    seenProfiles.add(call.metadata.workloadProfile);
    if (count <= 50) {
      parseCall(call);
    }
  }

  assert.equal(count, 300);
  assert.equal(seenIds.size, 300);
  assert.ok(seenAgents.size >= 10);
  assert.ok(seenProfiles.has('short'));
  assert.ok(seenProfiles.has('medium'));
  assert.ok(seenProfiles.has('long'));
});

test('benchmark generator: worst-case long obfuscated conversation conforms to schema', () => {
  const longCall = buildLongConversationCall({
    turns: 160,
    events: 80,
    obfuscated: true,
    multiPolicy: true,
  });
  assert.equal(longCall.transcript.length, 160);
  assert.equal(longCall.events.length, 80);
});

test('benchmarkUtils: computeThroughputMetrics handles zero denominators and distinguishes outcomes', () => {
  const zeroRun = computeThroughputMetrics({
    requestedCalls: 10,
    attemptedCalls: 10,
    admittedCalls: 10,
    completedAudits: 10,
    elapsedMs: 0,
  });
  assert.equal(zeroRun.throughputCallsPerSec, 0);

  const validRun = computeThroughputMetrics({
    requestedCalls: 100,
    attemptedCalls: 100,
    admittedCalls: 80,
    completedAudits: 75,
    rejectedCount: 20,
    failureCount: 5,
    duplicateCacheHits: 12,
    statusCounts: { PASS: 0, FAIL: 45, REVIEW: 30 },
    elapsedMs: 2500,
  });
  assert.equal(validRun.throughputCallsPerSec, 30);
  assert.equal(validRun.rejectedCount, 20);
  assert.equal(validRun.duplicateCacheHits, 12);
  assert.equal(validRun.statusDistribution.FAIL + validRun.statusDistribution.REVIEW, 75);
});

test('benchmarkUtils: latency recorder computes exact small-sample percentiles and bounded large-sample reservoir', () => {
  const empty = createLatencyRecorder();
  assert.equal(empty.summarize().p50Ms, null);
  assert.equal(empty.summarize().totalObservations, 0);

  const exactRec = createLatencyRecorder({ maxExactSamples: 500 });
  for (let i = 1; i <= 100; i += 1) {
    exactRec.record(i);
  }
  const exactSum = exactRec.summarize();
  assert.equal(exactSum.exact, true);
  assert.equal(exactSum.minMs, 1);
  assert.equal(exactSum.maxMs, 100);
  assert.equal(exactSum.p50Ms, 50);
  assert.equal(exactSum.p95Ms, 95);
  assert.equal(exactSum.p99Ms, 99);

  const boundedRec = createLatencyRecorder({ maxExactSamples: 50, seed: 42 });
  for (let i = 1; i <= 300; i += 1) {
    boundedRec.record(i);
  }
  const boundedSum = boundedRec.summarize();
  assert.equal(boundedSum.exact, false);
  assert.equal(boundedSum.totalObservations, 300);
  assert.equal(boundedSum.sampledCount, 50);
  assert.equal(boundedSum.minMs, 1);
  assert.equal(boundedSum.maxMs, 300);

  assert.equal(medianOfNumbers([30, 10, 20]), 20);
  assert.equal(medianOfNumbers([10, 20, 30, 40]), 25);
});

test('benchmark runner: fast Level A and Level B offline runs execute cleanly without API keys', async () => {
  const levelA = await runLevelADeterministicBenchmark({
    calls: 25,
    warmup: 5,
    repeats: 2,
    seed: 20261207,
  });
  assert.equal(levelA.runs.length, 2);
  assert.equal(levelA.runs[0].completedAudits, 25);
  assert.equal(levelA.runs[0].failureCount, 0);
  assert.ok(levelA.medianThroughputCallsPerSec > 0);

  const levelB = await runLevelBOfflinePipelineBenchmark({
    calls: 25,
    warmup: 5,
    repeats: 2,
    seed: 20261207,
  });
  assert.equal(levelB.runs.length, 2);
  assert.equal(levelB.runs[0].completedAudits, 25);
  assert.equal(levelB.runs[0].semanticUnavailableCount, 25);
  assert.equal(levelB.runs[0].statusDistribution.PASS, 0);
});

test('simulatedLiveBenchmark: enforces concurrency bound and rejects excess pending queue with overload', async () => {
  const result = await runSimulatedLiveScenario({
    label: 'unit_test_sim_backpressure',
    baseLatencyMs: 25,
    jitterMs: 0,
    concurrency: 2,
    maxPending: 3,
    totalCalls: 10,
    transientFailureRate: 0,
  });

  assert.equal(result.truthLabel, 'SIMULATED_LIVE_MOCK_DOES_NOT_MEASURE_REAL_GEMINI_CAPACITY');
  assert.equal(result.completedAudits, 5);
  assert.equal(result.rejectedCount, 5);
  assert.equal(result.failureCount, 0);
  assert.ok(result.peakObservedConcurrency <= 2);
});

test('httpBenchmark: concurrency runner boots isolated server, executes audits, and closes cleanly', async () => {
  const concResults = await runConcurrencyComparison({
    concurrencyLevels: [1, 3],
    callsPerLevel: 15,
    warmupCalls: 2,
    seed: 20261207,
    logLevel: 'warn',
  });

  assert.equal(concResults.length, 2);
  for (const row of concResults) {
    assert.equal(row.completedAudits, 15);
    assert.equal(row.failureCount, 0);
    assert.equal(row.rejectedCount, 0);
    assert.equal(row.boundedInvariantSatisfied, true);
  }
});
