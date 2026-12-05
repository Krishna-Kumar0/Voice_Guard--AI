import test from 'node:test';
import assert from 'node:assert/strict';

import { createMetricsService } from '../src/services/metricsService.js';

function makeSampleReport(status, semanticEvaluation = 'UNAVAILABLE', durationMs = 10) {
  return {
    auditId: `AUD-${Math.random().toString(36).slice(2, 7)}`,
    callId: 'CALL-MET',
    policyVersion: '1.0.0',
    evaluationMode: 'offline',
    evaluationCoverage: {
      deterministicRules: 'COMPLETED',
      structuredStateVerification: 'COMPLETED',
      semanticEvaluation,
      semanticCoverageNote: 'test',
    },
    status,
    violations: [],
    reviewReasons: status === 'REVIEW' ? ['test'] : [],
    requiresHumanReview: status !== 'PASS',
    processingDurationMs: durationMs,
    processingErrors: [],
    auditedAt: '2026-12-06T04:15:00+05:30',
  };
}

test('metricsService: tracks status counts, semantic unavailable/failures, and excludes duplicate reuses from completedAudits', () => {
  const m = createMetricsService();
  m.recordSubmission();
  m.recordCompletedAudit(makeSampleReport('PASS', 'COMPLETED', 12), {
    queueWaitMs: 1,
    requestDurationMs: 15,
  });
  m.recordSubmission();
  m.recordCompletedAudit(makeSampleReport('FAIL', 'FAILED', 20), {
    queueWaitMs: 2,
    requestDurationMs: 25,
  });
  m.recordSubmission();
  m.recordCompletedAudit(makeSampleReport('REVIEW', 'UNAVAILABLE', 8), {
    queueWaitMs: 0.5,
    requestDurationMs: 10,
  });

  // Duplicate reuse should not increment completedAudits or status counts
  m.recordSubmission();
  m.recordDuplicateReuse({ requestDurationMs: 1.2 });

  m.recordInvalidInput();
  m.recordInfrastructureFailure();
  m.recordIdempotencyConflict();

  const snap = m.getSnapshot();
  assert.equal(snap.counters.submittedAuditRequests, 4);
  assert.equal(snap.counters.completedAudits, 3);
  assert.equal(snap.counters.passCount, 1);
  assert.equal(snap.counters.failCount, 1);
  assert.equal(snap.counters.reviewCount, 1);
  assert.equal(snap.counters.duplicateReusedCount, 1);
  assert.equal(snap.counters.semanticUnavailableCount, 1);
  assert.equal(snap.counters.semanticFailureCount, 1);
  assert.equal(snap.counters.invalidInputCount, 1);
  assert.equal(snap.counters.infrastructureFailureCount, 1);
  assert.equal(snap.counters.idempotencyConflictCount, 1);
});

test('metricsService: returns null percentiles when sample count is below required minimum', () => {
  const m = createMetricsService();
  assert.equal(m.getSnapshot().latencyMs.engineProcessing.meanMs, null);
  assert.equal(m.getSnapshot().latencyMs.engineProcessing.p50Ms, null);

  for (let i = 1; i <= 4; i += 1) {
    m.recordCompletedAudit(makeSampleReport('PASS', 'COMPLETED', i * 10), {
      queueWaitMs: 1,
      requestDurationMs: i * 10 + 2,
    });
  }
  let snap = m.getSnapshot();
  assert.equal(snap.latencyMs.engineProcessing.sampleCount, 4);
  assert.equal(snap.latencyMs.engineProcessing.p50Ms, 20);
  assert.equal(snap.latencyMs.engineProcessing.p95Ms, null);
  assert.equal(snap.latencyMs.engineProcessing.p99Ms, null);

  m.recordCompletedAudit(makeSampleReport('PASS', 'COMPLETED', 50), {
    queueWaitMs: 1,
    requestDurationMs: 52,
  });
  snap = m.getSnapshot();
  assert.equal(snap.latencyMs.engineProcessing.p95Ms, 50);
  assert.equal(snap.latencyMs.engineProcessing.p99Ms, null);
});

test('metricsService: bounded latency window evicts oldest samples without unbounded growth', () => {
  const m = createMetricsService({ maxLatencySamples: 5 });
  for (let i = 1; i <= 25; i += 1) {
    m.recordCompletedAudit(makeSampleReport('PASS', 'COMPLETED', i * 10), {
      queueWaitMs: 0,
      requestDurationMs: i * 10,
    });
  }

  const snap = m.getSnapshot();
  assert.equal(snap.latencyMs.engineProcessing.sampleCount, 5);
  // Last 5 samples are 210, 220, 230, 240, 250 => mean = 230
  assert.equal(snap.latencyMs.engineProcessing.meanMs, 230);
});

test('metricsService: computes p99Ms accurately once at least 20 samples exist', () => {
  const m = createMetricsService();
  for (let i = 1; i <= 20; i += 1) {
    m.recordCompletedAudit(makeSampleReport('PASS', 'COMPLETED', i * 5), {
      queueWaitMs: 0,
      requestDurationMs: i * 5,
    });
  }

  const snap = m.getSnapshot();
  assert.equal(snap.latencyMs.engineProcessing.sampleCount, 20);
  assert.equal(snap.latencyMs.engineProcessing.p99Ms, 100);
});

test('metricsService: tracks queueWaitMs separately from engineProcessingMs', () => {
  const m = createMetricsService();
  m.recordCompletedAudit(makeSampleReport('PASS', 'COMPLETED', 10), {
    queueWaitMs: 45,
    requestDurationMs: 58,
  });

  const snap = m.getSnapshot();
  assert.equal(snap.latencyMs.engineProcessing.meanMs, 10);
  assert.equal(snap.latencyMs.queueWait.meanMs, 45);
  assert.equal(snap.latencyMs.endToEndRequest.meanMs, 58);
});
