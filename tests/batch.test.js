import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import {
  canonicalJsonStringify,
  computeRequestFingerprint,
  createAuditStore,
  IdempotencyConflictError,
} from '../src/services/auditStore.js';
import { createBatchProcessor, OverloadError } from '../src/services/batchProcessor.js';
import { createMetricsService } from '../src/services/metricsService.js';

function makeCall(callId, text = 'Friendly reminder regarding your payment.') {
  return {
    callId,
    agentId: 'AGT-BATCH-01',
    language: 'en-IN',
    transcript: [
      { turnId: 'T1', sequence: 1, speaker: 'agent', text },
    ],
    events: [{ eventId: 'E1', sequence: 2, type: 'CALL_ENDED' }],
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeReport(callId, overrides = {}) {
  return {
    auditId: `AUD-${callId}-${Math.random().toString(36).slice(2, 7)}`,
    callId,
    policyVersion: '1.0.0',
    evaluationMode: 'offline',
    evaluationCoverage: {
      deterministicRules: 'COMPLETED',
      structuredStateVerification: 'COMPLETED',
      semanticEvaluation: 'UNAVAILABLE',
      semanticCoverageNote: 'Offline mode.',
    },
    status: 'REVIEW',
    violations: [],
    reviewReasons: ['Offline mode.'],
    requiresHumanReview: true,
    processingDurationMs: 2.5,
    processingErrors: [],
    auditedAt: '2026-12-06T04:10:00+05:30',
    ...overrides,
  };
}

// --- Global Bounded Concurrency & Backpressure ---

test('batchProcessor: active operations never exceed maxConcurrency across simultaneous work and FIFO ordering holds', async () => {
  const metrics = createMetricsService();
  const processor = createBatchProcessor({
    maxConcurrency: 2,
    maxPending: 10,
    metricsService: metrics,
  });

  const gates = [deferred(), deferred(), deferred(), deferred(), deferred()];
  const fourthStarted = deferred();
  const startOrder = [];
  let maxObserved = 0;
  let currentlyRunning = 0;

  const promises = gates.map((gate, i) =>
    processor.submit(async () => {
      currentlyRunning += 1;
      if (currentlyRunning > maxObserved) {
        maxObserved = currentlyRunning;
      }
      startOrder.push(i);
      if (startOrder.length === 4) {
        fourthStarted.resolve();
      }
      await gate.promise;
      currentlyRunning -= 1;
      return i;
    })
  );

  await Promise.resolve();
  assert.equal(processor.getState().activeOperations, 2);
  assert.equal(processor.getState().pendingOperations, 3);
  assert.deepEqual(startOrder, [0, 1]);

  gates[0].resolve();
  gates[1].resolve();
  await fourthStarted.promise;
  assert.deepEqual(startOrder.slice(0, 4), [0, 1, 2, 3]);

  gates[2].resolve();
  gates[3].resolve();
  gates[4].resolve();
  const results = await Promise.all(promises);

  assert.deepEqual(results, [0, 1, 2, 3, 4]);
  assert.equal(maxObserved, 2);
  assert.equal(metrics.getSnapshot().concurrency.peakObservedConcurrency, 2);
});

test('batchProcessor: enforces bounded pending queue and rejects overload explicitly', async () => {
  const metrics = createMetricsService();
  const processor = createBatchProcessor({
    maxConcurrency: 1,
    maxPending: 2,
    metricsService: metrics,
  });

  const hold = deferred();
  const p1 = processor.submit(() => hold.promise);
  const p2 = processor.submit(() => Promise.resolve('ok-2'));
  const p3 = processor.submit(() => Promise.resolve('ok-3'));

  await assert.rejects(
    () => processor.submit(() => Promise.resolve('overflow')),
    (err) => err instanceof OverloadError && err.statusCode === 503 && err.code === 'AUDIT_QUEUE_OVERLOADED'
  );

  assert.equal(metrics.getSnapshot().counters.overloadRejectionCount, 1);

  hold.resolve('ok-1');
  assert.deepEqual(await Promise.all([p1, p2, p3]), ['ok-1', 'ok-2', 'ok-3']);
});

test('batchProcessor: failed operations release concurrency slots cleanly', async () => {
  const processor = createBatchProcessor({ maxConcurrency: 1, maxPending: 2 });

  await assert.rejects(() =>
    processor.submit(async () => {
      throw new Error('boom');
    })
  );

  assert.equal(processor.getState().activeOperations, 0);
  const recovered = await processor.submit(async () => 'recovered');
  assert.equal(recovered, 'recovered');
});

test('shared concurrency boundary enforces global limit across single-call and simultaneous batch HTTP requests', async () => {
  let active = 0;
  let peak = 0;
  const holdGate = deferred();
  const allThreeEntered = deferred();
  const allSixScheduled = deferred();
  let entered = 0;
  let submitted = 0;

  const cfg = loadConfig({
    AUDIT_MODE: 'offline',
    AUDIT_CONCURRENCY: '3',
    MAX_PENDING_AUDITS: '20',
    MAX_BATCH_SIZE: '10',
    LOG_LEVEL: 'error',
  });

  const metricsService = createMetricsService();
  const rawProcessor = createBatchProcessor({
    maxConcurrency: cfg.AUDIT_CONCURRENCY,
    maxPending: cfg.MAX_PENDING_AUDITS,
    metricsService,
  });
  const trackedProcessor = {
    ...rawProcessor,
    submit(fn) {
      submitted += 1;
      if (submitted === 6) {
        allSixScheduled.resolve();
      }
      return rawProcessor.submit(fn);
    },
  };

  const app = createApp({
    config: cfg,
    metricsService,
    batchProcessor: trackedProcessor,
    auditRunner: async (call) => {
      active += 1;
      entered += 1;
      if (active > peak) {
        peak = active;
      }
      assert.ok(active <= 3, `Expected active <= 3, got ${active}`);
      if (entered === 3) {
        allThreeEntered.resolve();
      }
      await holdGate.promise;
      active -= 1;
      return makeFakeReport(call.callId);
    },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const req1 = fetch(`${baseUrl}/api/v1/audit/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        calls: [makeCall('B1-1'), makeCall('B1-2'), makeCall('B1-3')],
      }),
    });
    const req2 = fetch(`${baseUrl}/api/v1/audit/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        calls: [makeCall('B2-1'), makeCall('B2-2')],
      }),
    });
    const reqSingle = fetch(`${baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeCall('SINGLE-1')),
    });

    await Promise.all([allThreeEntered.promise, allSixScheduled.promise]);
    assert.equal(entered, 3);
    assert.equal(peak, 3);
    assert.equal(rawProcessor.getState().activeOperations, 3);
    assert.equal(rawProcessor.getState().pendingOperations, 3);

    holdGate.resolve();
    const [r1, r2, r3] = await Promise.all([req1, req2, reqSingle]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(entered, 6);
    assert.equal(peak, 3);
    assert.equal(rawProcessor.getState().activeOperations, 0);
    assert.equal(rawProcessor.getState().pendingOperations, 0);
    assert.equal(metricsService.getSnapshot().concurrency.peakObservedConcurrency, 3);
  } finally {
    await app.locals.voiceguard.shutdown(1000);
    await new Promise((resolve) => server.close(resolve));
  }
});

test('batch result ordering is preserved and partial item failures do not corrupt siblings', async () => {
  const cfg = loadConfig({
    AUDIT_MODE: 'offline',
    AUDIT_CONCURRENCY: '2',
    MAX_BATCH_SIZE: '10',
    LOG_LEVEL: 'error',
  });
  const fastCompleted = deferred();

  const app = createApp({
    config: cfg,
    auditRunner: async (call) => {
      if (call.callId === 'FAIL-ME') {
        throw new Error('Simulated item error');
      }
      if (call.callId === 'SLOW-1') {
        await fastCompleted.promise;
      }
      const report = makeFakeReport(call.callId);
      if (call.callId === 'FAST-3') {
        fastCompleted.resolve();
      }
      return report;
    },
  });

  const res = await app.locals.voiceguard.auditService.executeBatchAudit({
    calls: [makeCall('SLOW-1'), makeCall('FAIL-ME'), makeCall('FAST-3')],
  });

  assert.deepEqual(
    res.results.map((r) => r.callId),
    ['SLOW-1', 'FAIL-ME', 'FAST-3']
  );
  assert.equal(res.results[0].outcome, 'AUDITED');
  assert.equal(res.results[1].outcome, 'FAILED');
  assert.equal(res.results[2].outcome, 'AUDITED');
  assert.equal(res.summary.auditedCount, 2);
  assert.equal(res.summary.failedCount, 1);
});

// --- Idempotency, Coalescing & Conflict Detection ---

test('canonicalJsonStringify normalizes object key order while preserving transcript sequence order', () => {
  const c1 = { callId: 'C1', agentId: 'A1', transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'First' }, { turnId: 'T2', sequence: 2, speaker: 'customer', text: 'Second' }] };
  const c2 = { transcript: [{ text: 'First', speaker: 'agent', sequence: 1, turnId: 'T1' }, { turnId: 'T2', sequence: 2, speaker: 'customer', text: 'Second' }], agentId: 'A1', callId: 'C1' };
  const c3 = { callId: 'C1', agentId: 'A1', transcript: [{ turnId: 'T2', sequence: 2, speaker: 'customer', text: 'Second' }, { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'First' }] };

  assert.equal(canonicalJsonStringify(c1), canonicalJsonStringify(c2));
  assert.notEqual(canonicalJsonStringify(c1), canonicalJsonStringify(c3));
});

test('concurrent identical requests coalesce to one execution and reuse result without inflating completedAudits', async () => {
  let executions = 0;
  const gate = deferred();
  const started = deferred();

  const cfg = loadConfig({ AUDIT_MODE: 'offline', LOG_LEVEL: 'error' });
  const app = createApp({
    config: cfg,
    auditRunner: async (call) => {
      executions += 1;
      started.resolve();
      await gate.promise;
      return makeFakeReport(call.callId);
    },
  });

  const { auditService, auditStore, metricsService } = app.locals.voiceguard;
  const call = makeCall('CALL-COALESCE');

  const p1 = auditService.executeSingleAudit(call, { idempotencyKey: 'idem-abc' });
  const p2 = auditService.executeSingleAudit(call, { idempotencyKey: 'idem-abc' });

  await started.promise;
  assert.equal(executions, 1);

  gate.resolve();
  const [res1, res2] = await Promise.all([p1, p2]);

  assert.equal(res1.report.auditId, res2.report.auditId);
  assert.equal(res1.reused, false);
  assert.equal(res2.reused, true);
  assert.equal(auditStore.stats().storedReports, 1);
  assert.equal(metricsService.getSnapshot().counters.completedAudits, 1);
  assert.equal(metricsService.getSnapshot().counters.duplicateReusedCount, 1);
});

test('reused Idempotency-Key with conflicting payload rejects with 409 conflict', async () => {
  const cfg = loadConfig({ AUDIT_MODE: 'offline', LOG_LEVEL: 'error' });
  const app = createApp({
    config: cfg,
    auditRunner: async (call) => makeFakeReport(call.callId),
  });

  const { auditService } = app.locals.voiceguard;
  await auditService.executeSingleAudit(makeCall('CALL-SAME-ID', 'Hello 1'), {
    idempotencyKey: 'shared-key-1',
  });

  // Same callId and key, different transcript payload -> conflict!
  await assert.rejects(
    () =>
      auditService.executeSingleAudit(makeCall('CALL-SAME-ID', 'Different text'), {
        idempotencyKey: 'shared-key-1',
      }),
    (err) => err instanceof IdempotencyConflictError && err.statusCode === 409
  );
});

test('different evaluationMode or policyVersion produces distinct fingerprints and allows re-evaluation', () => {
  const call = makeCall('CALL-REVAL');
  const hOffline = computeRequestFingerprint(call, {
    policyVersion: '1.0.0',
    evaluationMode: 'offline',
  });
  const hLive = computeRequestFingerprint(call, {
    policyVersion: '1.0.0',
    evaluationMode: 'live',
    model: 'gemini-3.1-flash-lite',
  });
  const hNewPolicy = computeRequestFingerprint(call, {
    policyVersion: '2.0.0',
    evaluationMode: 'offline',
  });

  assert.notEqual(hOffline, hLive);
  assert.notEqual(hOffline, hNewPolicy);
});

test('failed infrastructure audit is not cached and can be retried cleanly', async () => {
  let attempt = 0;
  const cfg = loadConfig({ AUDIT_MODE: 'offline', LOG_LEVEL: 'error' });
  const app = createApp({
    config: cfg,
    auditRunner: async (call) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('Transient DB/engine failure');
      }
      return makeFakeReport(call.callId);
    },
  });

  const { auditService } = app.locals.voiceguard;
  const call = makeCall('CALL-RETRY-1');

  await assert.rejects(() => auditService.executeSingleAudit(call, { idempotencyKey: 'retry-key' }));
  const ok = await auditService.executeSingleAudit(call, { idempotencyKey: 'retry-key' });
  assert.equal(ok.reused, false);
  assert.equal(ok.report.callId, 'CALL-RETRY-1');
});

// --- Bounded Storage, JSONL Serialization & Graceful Drain ---

test('auditStore enforces bounded maxRecords retention', async () => {
  const store = createAuditStore({ maxRecords: 2 });
  const r1 = makeFakeReport('C1');
  const r2 = makeFakeReport('C2');
  const r3 = makeFakeReport('C3');

  await store.saveReport(r1);
  await store.saveReport(r2);
  await store.saveReport(r3);

  assert.equal(store.stats().storedReports, 2);
  assert.equal(store.getByAuditId(r1.auditId), null);
  assert.equal(store.getByAuditId(r2.auditId).callId, 'C2');
  assert.equal(store.getByAuditId(r3.auditId).callId, 'C3');
});

test('auditStore serializes concurrent JSONL writes and recovers skipping malformed trailing lines', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voiceguard-store-'));
  const persistPath = path.join(tmpDir, 'audits.jsonl');

  try {
    const store1 = createAuditStore({ maxRecords: 100, persistPath });
    const reports = Array.from({ length: 10 }, (_, i) => makeFakeReport(`PERSIST-${i}`));

    await Promise.all(reports.map((r) => store1.saveReport(r)));
    await store1.flush();

    // Simulate incomplete trailing crash write
    await fs.appendFile(persistPath, '{"auditId":"BROKEN_PARTIAL_LINE', 'utf8');

    const store2 = createAuditStore({ maxRecords: 100, persistPath });
    assert.equal(store2.stats().storedReports, 10);
    for (const r of reports) {
      assert.equal(store2.getByAuditId(r.auditId).callId, r.callId);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('batchProcessor.drain rejects subsequent submissions and waits for active tasks', async () => {
  const processor = createBatchProcessor({ maxConcurrency: 1, maxPending: 5 });
  const hold = deferred();
  let completed = false;

  const task = processor.submit(async () => {
    await hold.promise;
    completed = true;
    return 'done';
  });

  const drainPromise = processor.drain(1000);
  await assert.rejects(
    () => processor.submit(async () => 'rejected'),
    (err) => err instanceof OverloadError && err.code === 'SERVER_SHUTTING_DOWN'
  );

  hold.resolve();
  const [taskRes, drainRes] = await Promise.all([task, drainPromise]);
  assert.equal(taskRes, 'done');
  assert.equal(completed, true);
  assert.equal(drainRes.drained, true);
});

test('auditStore idempotency entries expire cleanly after TTL allowing fresh execution', async () => {
  const store = createAuditStore({ maxRecords: 50, idempotencyTtlMs: 20 });
  const r1 = makeFakeReport('TTL-1');
  await store.saveReport(r1, { keys: ['hdr:ttl-key'], payloadHash: 'hash-1' });

  assert.equal(
    store.lookupOrJoin({
      idempotencyHeaderKey: 'ttl-key',
      contentKey: 'hash-1',
      payloadHash: 'hash-1',
    }).hit,
    true
  );

  await new Promise((r) => setTimeout(r, 35));
  assert.equal(
    store.lookupOrJoin({
      idempotencyHeaderKey: 'ttl-key',
      contentKey: 'hash-1',
      payloadHash: 'hash-1',
    }).hit,
    false
  );
});

test('auditStore evicts idempotency pointers when oldest reports roll out of bounded storage', async () => {
  const store = createAuditStore({ maxRecords: 1 });
  const r1 = makeFakeReport('EV-1');
  const r2 = makeFakeReport('EV-2');

  await store.saveReport(r1, { keys: ['hdr:k1'], payloadHash: 'h1' });
  await store.saveReport(r2, { keys: ['hdr:k2'], payloadHash: 'h2' });

  assert.equal(store.getByAuditId(r1.auditId), null);
  assert.equal(
    store.lookupOrJoin({
      idempotencyHeaderKey: 'k1',
      contentKey: 'h1',
      payloadHash: 'h1',
    }).hit,
    false
  );
});

test('independent calls inside a single batch maintain isolated state verification', async () => {
  const cfg = loadConfig({
    AUDIT_MODE: 'offline',
    AUDIT_CONCURRENCY: '2',
    MAX_BATCH_SIZE: '10',
    LOG_LEVEL: 'error',
  });
  const app = createApp({ config: cfg });

  const verifiedCall = {
    callId: 'BATCH-ISO-VERIFIED',
    agentId: 'AGT-1',
    transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Your balance is 5000 units.' }],
    events: [
      { eventId: 'E1', sequence: 0 + 1, type: 'IDENTITY_VERIFIED' },
    ],
  };
  // Fix sequence so turn=2, event1=1
  verifiedCall.transcript[0].sequence = 2;
  verifiedCall.events.push({
    eventId: 'E2',
    sequence: 3,
    type: 'PROTECTED_INFORMATION_DISCLOSED',
    details: { field: 'balance' },
  });

  const unverifiedCall = {
    callId: 'BATCH-ISO-UNVERIFIED',
    agentId: 'AGT-1',
    transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Your balance is 5000 units.' }],
    events: [
      {
        eventId: 'E1',
        sequence: 2,
        type: 'PROTECTED_INFORMATION_DISCLOSED',
        details: { field: 'balance' },
      },
    ],
  };

  const batchRes = await app.locals.voiceguard.auditService.executeBatchAudit({
    calls: [verifiedCall, unverifiedCall],
  });

  assert.equal(batchRes.results[0].report.status, 'REVIEW');
  assert.equal(batchRes.results[0].report.violations.length, 0);
  assert.equal(batchRes.results[1].report.status, 'FAIL');
  assert.equal(batchRes.results[1].report.violations[0].policyId, 'P04');
});
