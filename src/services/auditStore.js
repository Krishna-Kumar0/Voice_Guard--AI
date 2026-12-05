import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

import { createLogger } from '../utils/logger.js';

const logger = createLogger();

export class IdempotencyConflictError extends Error {
  constructor(message = 'Idempotency key was reused with a conflicting call payload') {
    super(message);
    this.name = 'IdempotencyConflictError';
    this.code = 'IDEMPOTENCY_CONFLICT';
    this.statusCode = 409;
  }
}

/**
 * Produces deterministic canonical JSON serialization:
 * - Object keys are sorted lexicographically recursively.
 * - Array element ordering (such as transcript turns and events) is strictly preserved.
 */
export function canonicalJsonStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  const entries = keys.map(
    (k) => `${JSON.stringify(k)}:${canonicalJsonStringify(value[k])}`
  );
  return `{${entries.join(',')}}`;
}

/**
 * Computes a SHA-256 fingerprint over the canonical call payload and evaluation scope
 * (callId alone is never treated as proof of payload equivalence).
 */
export function computeRequestFingerprint(
  validatedCall,
  { policyVersion, evaluationMode, model = null }
) {
  const canonicalPayload = canonicalJsonStringify({
    call: validatedCall,
    policyVersion,
    evaluationMode,
    model: evaluationMode === 'live' ? model || null : null,
  });

  return crypto.createHash('sha256').update(canonicalPayload).digest('hex');
}

/**
 * Bounded-retention audit report store with in-flight coalescing, payload-conflict
 * detection, and optional serialized JSONL persistence (sanitized reports only).
 *
 * Limitations:
 * - In-process memory/file store is single-process only and does not provide
 *   distributed cross-instance exactly-once guarantees.
 */
export function createAuditStore({
  maxRecords = 5000,
  idempotencyTtlMs = 86400000,
  persistPath = null,
} = {}) {
  const reportsByAuditId = new Map();
  // key -> { payloadHash, auditId, createdAt }
  const idempotencyRecords = new Map();
  // auditId -> string[] (reverse index enabling O(1) amortized eviction cleanup)
  const keysByAuditId = new Map();
  // key -> { payloadHash, promise }
  const inFlightRequests = new Map();

  let writeQueue = Promise.resolve();
  let initialized = false;
  let persistedLineCount = 0;

  function pruneExpiredIdempotency(nowMs = Date.now()) {
    // Entries are inserted in chronological order (deleted before re-set), so stop at first non-expired key.
    for (const [key, entry] of idempotencyRecords.entries()) {
      if (nowMs - entry.createdAt > idempotencyTtlMs) {
        idempotencyRecords.delete(key);
      } else {
        break;
      }
    }
  }

  function evictOldestIfFull() {
    while (reportsByAuditId.size >= maxRecords) {
      const oldestAuditId = reportsByAuditId.keys().next().value;
      if (!oldestAuditId) {
        break;
      }
      reportsByAuditId.delete(oldestAuditId);
      const linkedKeys = keysByAuditId.get(oldestAuditId);
      if (linkedKeys) {
        for (const key of linkedKeys) {
          const entry = idempotencyRecords.get(key);
          if (entry && entry.auditId === oldestAuditId) {
            idempotencyRecords.delete(key);
          }
        }
        keysByAuditId.delete(oldestAuditId);
      }
    }
  }

  function enqueueSerializedAppend(report) {
    if (!persistPath) {
      return Promise.resolve();
    }
    const line = `${JSON.stringify(report)}\n`;
    writeQueue = writeQueue
      .then(async () => {
        await fsPromises.mkdir(path.dirname(persistPath), { recursive: true });
        persistedLineCount += 1;
        if (persistedLineCount >= maxRecords * 2) {
          // Compact JSONL log atomically to keep disk usage bounded to <= 2 * maxRecords
          const tmpPath = `${persistPath}.${process.pid}.tmp`;
          const compacted = Array.from(reportsByAuditId.values())
            .map((r) => JSON.stringify(r))
            .join('\n');
          await fsPromises.writeFile(tmpPath, compacted ? `${compacted}\n` : '', 'utf8');
          await fsPromises.rename(tmpPath, persistPath);
          persistedLineCount = reportsByAuditId.size;
        } else {
          await fsPromises.appendFile(persistPath, line, 'utf8');
        }
      })
      .catch((error) => {
        logger.error('Failed to persist audit report line', {
          auditId: report.auditId,
          errorMessage: error.message,
        });
      });
    return writeQueue;
  }

  function initSync() {
    if (initialized) {
      return;
    }
    initialized = true;
    if (!persistPath || !fs.existsSync(persistPath)) {
      return;
    }

    let raw;
    try {
      raw = fs.readFileSync(persistPath, 'utf8');
    } catch (error) {
      logger.error('Failed to read JSONL audit store on startup; continuing with empty in-memory store', {
        errorMessage: error.message,
      });
      return;
    }
    const lines = raw.split(/\r?\n/);
    let recovered = 0;
    let skippedMalformed = 0;

    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed.auditId === 'string' && parsed.callId) {
          evictOldestIfFull();
          reportsByAuditId.set(parsed.auditId, parsed);
          recovered += 1;
          persistedLineCount += 1;
        } else {
          skippedMalformed += 1;
        }
      } catch {
        skippedMalformed += 1;
      }
    }

    if (skippedMalformed > 0) {
      logger.warn('Skipped malformed trailing/corrupt JSONL audit records on recovery', {
        recovered,
        skippedMalformed,
      });
    }
  }

  initSync();

  return {
    getByAuditId(auditId) {
      return reportsByAuditId.get(auditId) || null;
    },

    /**
     * Checks whether a completed report or active in-flight promise exists for the
     * given idempotency key(s), rejecting payload mismatches with IdempotencyConflictError.
     */
    lookupOrJoin({ idempotencyHeaderKey, contentKey, payloadHash }) {
      const nowMs = Date.now();
      pruneExpiredIdempotency(nowMs);

      const keysToCheck = [];
      if (idempotencyHeaderKey) {
        keysToCheck.push(`hdr:${idempotencyHeaderKey}`);
      }
      keysToCheck.push(`content:${contentKey}`);

      // Check in-flight executions first
      for (const key of keysToCheck) {
        const active = inFlightRequests.get(key);
        if (active) {
          if (active.payloadHash !== payloadHash) {
            throw new IdempotencyConflictError(
              'Concurrent request used the same Idempotency-Key with a different payload or evaluation context.'
            );
          }
          return { hit: true, inFlightPromise: active.promise };
        }
      }

      // Check completed non-expired reports
      for (const key of keysToCheck) {
        const existing = idempotencyRecords.get(key);
        if (existing) {
          if (existing.payloadHash !== payloadHash) {
            throw new IdempotencyConflictError(
              'Idempotency-Key was previously used with a different payload or evaluation context.'
            );
          }
          const report = reportsByAuditId.get(existing.auditId);
          if (report) {
            return { hit: true, report };
          }
          idempotencyRecords.delete(key);
        }
      }

      return { hit: false, keys: keysToCheck };
    },

    registerInFlight(keys, payloadHash, promise) {
      for (const key of keys) {
        inFlightRequests.set(key, { payloadHash, promise });
      }
    },

    clearInFlight(keys) {
      for (const key of keys) {
        inFlightRequests.delete(key);
      }
    },

    async saveReport(report, { keys = [], payloadHash = null } = {}) {
      evictOldestIfFull();
      reportsByAuditId.set(report.auditId, report);

      const nowMs = Date.now();
      const recordedKeys = [];
      for (const key of keys) {
        if (payloadHash) {
          // Delete first to guarantee Map iteration order matches chronological createdAt
          idempotencyRecords.delete(key);
          idempotencyRecords.set(key, {
            payloadHash,
            auditId: report.auditId,
            createdAt: nowMs,
          });
          recordedKeys.push(key);
        }
      }
      if (recordedKeys.length > 0) {
        keysByAuditId.set(report.auditId, recordedKeys);
      }

      await enqueueSerializedAppend(report);
      return report;
    },

    async flush() {
      await writeQueue;
    },

    stats() {
      return {
        storedReports: reportsByAuditId.size,
        maxRecords,
        activeIdempotencyKeys: idempotencyRecords.size,
        inFlightCount: inFlightRequests.size,
        persistenceEnabled: Boolean(persistPath),
      };
    },
  };
}
