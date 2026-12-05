function createBoundedSampleWindow(maxSamples) {
  const buffer = [];
  let writeIdx = 0;

  return {
    push(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return;
      }
      if (buffer.length < maxSamples) {
        buffer.push(value);
      } else {
        buffer[writeIdx] = value;
        writeIdx = (writeIdx + 1) % maxSamples;
      }
    },
    summarize() {
      const count = buffer.length;
      if (count === 0) {
        return {
          sampleCount: 0,
          meanMs: null,
          p50Ms: null,
          p95Ms: null,
          p99Ms: null,
        };
      }

      const sorted = [...buffer].sort((a, b) => a - b);
      const sum = sorted.reduce((acc, v) => acc + v, 0);
      const percentile = (p, minRequired) => {
        if (count < minRequired) {
          return null;
        }
        const idx = Math.min(count - 1, Math.max(0, Math.ceil((p / 100) * count) - 1));
        return Number(sorted[idx].toFixed(3));
      };

      return {
        sampleCount: count,
        meanMs: Number((sum / count).toFixed(3)),
        p50Ms: percentile(50, 1),
        p95Ms: percentile(95, 5),
        p99Ms: percentile(99, 20),
      };
    },
  };
}

/**
 * Bounded-memory operational metrics service tracking real audit activity,
 * outcomes, concurrency, overload rejections, duplicate reuses, and latencies.
 */
export function createMetricsService({ maxLatencySamples = 1000 } = {}) {
  const startedAt = new Date().toISOString();

  const counters = {
    submittedAuditRequests: 0,
    completedAudits: 0,
    passCount: 0,
    failCount: 0,
    reviewCount: 0,
    invalidInputCount: 0,
    infrastructureFailureCount: 0,
    overloadRejectionCount: 0,
    duplicateReusedCount: 0,
    idempotencyConflictCount: 0,
    semanticUnavailableCount: 0,
    semanticFailureCount: 0,
  };

  let peakObservedConcurrency = 0;
  const engineLatency = createBoundedSampleWindow(maxLatencySamples);
  const queueWaitLatency = createBoundedSampleWindow(maxLatencySamples);
  const requestLatency = createBoundedSampleWindow(maxLatencySamples);

  return {
    recordSubmission() {
      counters.submittedAuditRequests += 1;
    },

    recordInvalidInput() {
      counters.invalidInputCount += 1;
    },

    recordInfrastructureFailure() {
      counters.infrastructureFailureCount += 1;
    },

    recordOverloadRejection() {
      counters.overloadRejectionCount += 1;
    },

    recordIdempotencyConflict() {
      counters.idempotencyConflictCount += 1;
    },

    recordDuplicateReuse({ requestDurationMs } = {}) {
      counters.duplicateReusedCount += 1;
      if (typeof requestDurationMs === 'number') {
        requestLatency.push(requestDurationMs);
      }
    },

    observeConcurrency(activeCount) {
      if (activeCount > peakObservedConcurrency) {
        peakObservedConcurrency = activeCount;
      }
    },

    recordCompletedAudit(report, { queueWaitMs = 0, requestDurationMs } = {}) {
      counters.completedAudits += 1;

      if (report.status === 'PASS') {
        counters.passCount += 1;
      } else if (report.status === 'FAIL') {
        counters.failCount += 1;
      } else if (report.status === 'REVIEW') {
        counters.reviewCount += 1;
      }

      const semState = report.evaluationCoverage?.semanticEvaluation;
      if (semState === 'UNAVAILABLE') {
        counters.semanticUnavailableCount += 1;
      } else if (semState === 'FAILED') {
        counters.semanticFailureCount += 1;
      }

      engineLatency.push(report.processingDurationMs);
      queueWaitLatency.push(queueWaitMs);
      if (typeof requestDurationMs === 'number') {
        requestLatency.push(requestDurationMs);
      }
    },

    getSnapshot({ concurrencyState = null, limits = null } = {}) {
      return {
        startedAt,
        counters: { ...counters },
        concurrency: {
          activeOperations: concurrencyState?.activeOperations ?? 0,
          pendingOperations: concurrencyState?.pendingOperations ?? 0,
          peakObservedConcurrency,
          acceptingWork: concurrencyState?.acceptingWork ?? true,
        },
        latencyMs: {
          engineProcessing: engineLatency.summarize(),
          queueWait: queueWaitLatency.summarize(),
          endToEndRequest: requestLatency.summarize(),
        },
        sampling: {
          maxLatencySamples,
          minSamplesForPercentiles: { p50: 1, p95: 5, p99: 20 },
          note: 'Percentiles return null when fewer than minSamplesForPercentiles samples are recorded.',
        },
        limits: limits || undefined,
      };
    },
  };
}
