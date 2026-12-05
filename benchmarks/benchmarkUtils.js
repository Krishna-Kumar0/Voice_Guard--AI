import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  monitorEventLoopDelay,
  performance,
} from 'node:perf_hooks';

/**
 * Deterministic 32-bit PRNG (Mulberry32) for reproducible benchmark workloads and latency jitter.
 */
export function createSeededRng(seed = 20261207) {
  let state = Number(seed) >>> 0;
  return function nextRandom() {
    state += 0x6d2b79f5;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Captures sanitized host/runtime metadata without exposing usernames or home paths.
 */
export function getEnvironmentSnapshot() {
  const cpus = os.cpus() || [];
  const firstCpu = cpus[0]?.model ? String(cpus[0].model).trim() : 'unknown';

  return {
    nodeVersion: process.version,
    platform: os.platform(),
    osRelease: os.release(),
    arch: os.arch(),
    cpuModel: firstCpu,
    logicalCpuCount: cpus.length || 1,
    totalMemoryMb: Number((os.totalmem() / (1024 * 1024)).toFixed(2)),
  };
}

/**
 * Computes exact percentile from an already-sorted numeric array using nearest-rank.
 */
export function percentileFromSorted(sortedValues, p) {
  if (!Array.isArray(sortedValues) && !(sortedValues instanceof Float64Array)) {
    return null;
  }
  const n = sortedValues.length;
  if (n === 0) {
    return null;
  }
  const clampedP = Math.min(100, Math.max(0, p));
  if (clampedP === 0) {
    return Number(sortedValues[0].toFixed(3));
  }
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((clampedP / 100) * n) - 1));
  return Number(sortedValues[idx].toFixed(3));
}

/**
 * Bounded-memory latency recorder:
 * - Stores exact samples (Float64Array) up to `maxExactSamples` (default 100,000 => ~800 KB).
 * - When `count > maxExactSamples` (e.g., 1,000,000 calls), retains a deterministic
 *   reservoir of `maxExactSamples` samples plus exact global `min`, `max`, and `mean`.
 */
export function createLatencyRecorder({ maxExactSamples = 100000, seed = 20261207 } = {}) {
  const samples = new Float64Array(maxExactSamples);
  const rng = createSeededRng(seed);
  let count = 0;
  let stored = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;

  return {
    record(durationMs) {
      if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
        return;
      }
      count += 1;
      sum += durationMs;
      if (durationMs < min) min = durationMs;
      if (durationMs > max) max = durationMs;

      if (stored < maxExactSamples) {
        samples[stored] = durationMs;
        stored += 1;
      } else {
        // Deterministic Algorithm R reservoir replacement for bounded RAM at 1M scale
        const replaceIdx = Math.floor(rng() * count);
        if (replaceIdx < maxExactSamples) {
          samples[replaceIdx] = durationMs;
        }
      }
    },

    summarize() {
      if (count === 0) {
        return {
          totalObservations: 0,
          sampledCount: 0,
          percentileMethod: 'none',
          exact: true,
          minMs: null,
          meanMs: null,
          p50Ms: null,
          p95Ms: null,
          p99Ms: null,
          maxMs: null,
        };
      }

      const slice = samples.subarray(0, stored);
      slice.sort();
      const isExact = count <= maxExactSamples;

      return {
        totalObservations: count,
        sampledCount: stored,
        percentileMethod: isExact
          ? 'exact_nearest_rank'
          : 'seeded_reservoir_nearest_rank',
        exact: isExact,
        minMs: Number(min.toFixed(3)),
        meanMs: Number((sum / count).toFixed(3)),
        p50Ms: percentileFromSorted(slice, 50),
        p95Ms: count >= 5 ? percentileFromSorted(slice, 95) : null,
        p99Ms: count >= 20 ? percentileFromSorted(slice, 99) : null,
        maxMs: Number(max.toFixed(3)),
      };
    },
  };
}

/**
 * Samples process memory, CPU utilization, event loop utilization, and event loop delay
 * across a benchmark window without perturbing tight audit loops unnecessarily.
 */
export function createResourceMonitor({ sampleIntervalMs = 50, enableLoopDelay = true } = {}) {
  const initialMemory = process.memoryUsage();
  const initialCpu = process.cpuUsage();
  const initialElu = performance.eventLoopUtilization();

  let peakRssBytes = initialMemory.rss;
  let peakHeapUsedBytes = initialMemory.heapUsed;
  let peakExternalBytes = initialMemory.external;

  let histogram = null;
  if (enableLoopDelay) {
    histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
  }

  function sampleMemory() {
    const mem = process.memoryUsage();
    if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
    if (mem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = mem.heapUsed;
    if (mem.external > peakExternalBytes) peakExternalBytes = mem.external;
    return mem;
  }

  const timer = setInterval(sampleMemory, sampleIntervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    stop() {
      clearInterval(timer);
      const finalMemory = sampleMemory();
      const cpuDelta = process.cpuUsage(initialCpu);
      const eluDelta = performance.eventLoopUtilization(initialElu);

      let eventLoopDelayMs = null;
      if (histogram) {
        histogram.disable();
        const nsToMs = (ns) =>
          typeof ns === 'number' && Number.isFinite(ns) && ns >= 0 && ns < 1e15
            ? Number((ns / 1e6).toFixed(3))
            : null;
        eventLoopDelayMs = {
          sampleCount: histogram.count,
          minMs: histogram.count > 0 ? nsToMs(histogram.min) : null,
          meanMs: histogram.count > 0 ? nsToMs(histogram.mean) : null,
          p50Ms: histogram.count > 0 ? nsToMs(histogram.percentile(50)) : null,
          p95Ms: histogram.count > 0 ? nsToMs(histogram.percentile(95)) : null,
          p99Ms: histogram.count > 0 ? nsToMs(histogram.percentile(99)) : null,
          maxMs: histogram.count > 0 ? nsToMs(histogram.max) : null,
          exceedsCount: histogram.exceeds,
        };
      }

      const toMb = (bytes) => Number((bytes / (1024 * 1024)).toFixed(2));

      return {
        memoryMb: {
          initialRssMb: toMb(initialMemory.rss),
          finalRssMb: toMb(finalMemory.rss),
          sampledPeakRssMb: toMb(peakRssBytes),
          initialHeapUsedMb: toMb(initialMemory.heapUsed),
          finalHeapUsedMb: toMb(finalMemory.heapUsed),
          sampledPeakHeapUsedMb: toMb(peakHeapUsedBytes),
          sampledPeakExternalMb: toMb(peakExternalBytes),
          samplingNote:
            'Sampled periodically via process.memoryUsage(); transient intra-interval GC spikes may exceed sampledPeak.',
        },
        cpuMs: {
          userMs: Number((cpuDelta.user / 1000).toFixed(3)),
          systemMs: Number((cpuDelta.system / 1000).toFixed(3)),
          totalCpuMs: Number(((cpuDelta.user + cpuDelta.system) / 1000).toFixed(3)),
        },
        eventLoopUtilization: {
          activeMs: Number(eluDelta.active.toFixed(3)),
          idleMs: Number(eluDelta.idle.toFixed(3)),
          utilizationRatio: Number(eluDelta.utilization.toFixed(4)),
        },
        eventLoopDelayMs,
      };
    },
  };
}

/**
 * Computes reproducible throughput and status accounting metrics with zero-denominator guards.
 */
export function computeThroughputMetrics({
  requestedCalls = 0,
  attemptedCalls = 0,
  admittedCalls = 0,
  completedAudits = 0,
  rejectedCount = 0,
  failureCount = 0,
  duplicateCacheHits = 0,
  statusCounts = { PASS: 0, FAIL: 0, REVIEW: 0 },
  elapsedMs = 0,
}) {
  const safeElapsedMs = typeof elapsedMs === 'number' && elapsedMs > 0 ? elapsedMs : 0;
  const elapsedSec = safeElapsedMs / 1000;
  const throughputCallsPerSec =
    elapsedSec > 0 && completedAudits > 0
      ? Number((completedAudits / elapsedSec).toFixed(2))
      : 0;

  return {
    requestedCalls,
    attemptedCalls,
    admittedCalls,
    completedAudits,
    rejectedCount,
    failureCount,
    duplicateCacheHits,
    statusDistribution: {
      PASS: statusCounts.PASS || 0,
      FAIL: statusCounts.FAIL || 0,
      REVIEW: statusCounts.REVIEW || 0,
    },
    elapsedMs: Number(safeElapsedMs.toFixed(3)),
    elapsedSec: Number(elapsedSec.toFixed(4)),
    throughputCallsPerSec,
  };
}

export function medianOfNumbers(values) {
  const clean = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (clean.length === 0) {
    return null;
  }
  const mid = Math.floor(clean.length / 2);
  if (clean.length % 2 === 1) {
    return Number(clean[mid].toFixed(3));
  }
  return Number(((clean[mid - 1] + clean[mid]) / 2).toFixed(3));
}

/**
 * Scrubs local home directory / username path leaks before persisting benchmark artifacts.
 */
export function sanitizeArtifactValue(value) {
  const homeDir = os.homedir();
  const username = os.userInfo()?.username;
  const scrubString = (str) => {
    let out = str;
    if (homeDir) {
      out = out.split(homeDir).join('<HOME>');
      out = out.split(homeDir.replace(/\\/g, '/')).join('<HOME>');
    }
    if (username && username.length >= 3) {
      out = out.split(username).join('<USER>');
    }
    return out;
  };

  if (typeof value === 'string') {
    return scrubString(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeArtifactValue);
  }
  if (value && typeof value === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      clean[k] = sanitizeArtifactValue(v);
    }
    return clean;
  }
  return value;
}

export async function writeSanitizedJsonArtifact(filePath, payload) {
  const sanitized = sanitizeArtifactValue(payload);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
  return path.relative(process.cwd(), filePath).replace(/\\/g, '/');
}
