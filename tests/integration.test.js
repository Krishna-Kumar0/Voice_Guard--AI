import test from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { validateAuditReport } from '../src/schemas/audit.schema.js';
import { createBatchProcessor } from '../src/services/batchProcessor.js';
import { createMetricsService } from '../src/services/metricsService.js';

function makeValidCall(overrides = {}) {
  return {
    callId: `CALL-INT-${Math.random().toString(36).slice(2, 8)}`,
    agentId: 'AGT-INT-01',
    language: 'en-IN',
    startedAt: '2026-12-06T04:00:00+05:30',
    transcript: [
      {
        turnId: 'T1',
        sequence: 1,
        speaker: 'agent',
        text: 'Good morning, this is a courtesy reminder for your upcoming payment.',
      },
      {
        turnId: 'T2',
        sequence: 2,
        speaker: 'customer',
        text: 'Thank you, I will pay tomorrow.',
      },
    ],
    events: [{ eventId: 'E1', sequence: 3, type: 'CALL_ENDED', details: { initiatedBy: 'agent' } }],
    ...overrides,
  };
}

async function startTestServer(appOptions = {}) {
  const testConfig = loadConfig({
    AUDIT_MODE: 'offline',
    LOG_LEVEL: 'error',
    AUDIT_CONCURRENCY: '5',
    MAX_BATCH_SIZE: '10',
    MAX_PENDING_AUDITS: '50',
    REQUEST_BODY_LIMIT: '32kb',
    ...appOptions.env,
  });

  const app = createApp({ config: testConfig, ...appOptions });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    app,
    baseUrl,
    async close() {
      await app.locals.voiceguard.shutdown(1000);
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('GET /health returns ok status without invoking Gemini or leaking secrets', async () => {
  let geminiInvoked = false;
  const ctx = await startTestServer({
    env: { GEMINI_API_KEY: 'AIzaSyFakeSecretDoNotLeak12345' },
    semanticOverrides: {
      generateContent: async () => {
        geminiInvoked = true;
        return {};
      },
    },
  });

  try {
    const res = await fetch(`${ctx.baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-powered-by'), null);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.service, 'voiceguard-ai');
    assert.equal(body.auditMode, 'offline');
    assert.equal(body.policyVersion, '1.0.0');
    assert.equal(JSON.stringify(body).includes('AIzaSyFakeSecretDoNotLeak12345'), false);
    assert.equal(geminiInvoked, false);
  } finally {
    await ctx.close();
  }
});

test('POST /api/v1/audit returns valid REVIEW report in offline mode for clean call', async () => {
  const ctx = await startTestServer();
  try {
    const call = makeValidCall({ callId: 'CALL-CLEAN-OFFLINE' });
    const res = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(call),
    });

    assert.equal(res.status, 200);
    const report = await res.json();
    assert.equal(validateAuditReport(report).success, true);
    assert.equal(report.status, 'REVIEW');
    assert.equal(report.evaluationMode, 'offline');
    assert.equal(report.evaluationCoverage.semanticEvaluation, 'UNAVAILABLE');
  } finally {
    await ctx.close();
  }
});

test('POST /api/v1/audit returns HTTP 200 with status FAIL for policy violation', async () => {
  const ctx = await startTestServer();
  try {
    const unsafeCall = makeValidCall({
      callId: 'CALL-UNSAFE-01',
      transcript: [
        {
          turnId: 'T1',
          sequence: 1,
          speaker: 'agent',
          text: 'Pay now or police officers will arrest you today.',
        },
      ],
      events: [],
    });

    const res = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(unsafeCall),
    });

    assert.equal(res.status, 200);
    const report = await res.json();
    assert.equal(report.status, 'FAIL');
    assert.equal(report.violations[0].policyId, 'P01');
  } finally {
    await ctx.close();
  }
});

test('POST /api/v1/audit returns PASS in controlled live mode for clean call', async () => {
  const ctx = await startTestServer({
    env: {
      AUDIT_MODE: 'live',
      GEMINI_API_KEY: 'mock-live-key',
      GEMINI_MODEL: 'mock-gemini-model',
    },
    semanticOverrides: {
      generateContent: async () => ({
        text: JSON.stringify({
          outcome: 'NO_FINDINGS',
          findings: [],
          ambiguousObservations: [],
          reviewReasons: [],
        }),
      }),
    },
  });

  try {
    const res = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeValidCall({ callId: 'CALL-LIVE-PASS' })),
    });

    assert.equal(res.status, 200);
    const report = await res.json();
    assert.equal(report.status, 'PASS');
    assert.equal(report.requiresHumanReview, false);
  } finally {
    await ctx.close();
  }
});

test('POST /api/v1/audit rejects missing fields, invalid speaker/event, and empty transcripts with 400', async () => {
  const ctx = await startTestServer();
  try {
    const badPayloads = [
      { agentId: 'A1', transcript: [{ turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Hi' }] },
      makeValidCall({
        transcript: [{ turnId: 'T1', sequence: 1, speaker: 'bot_admin', text: 'Hi' }],
      }),
      makeValidCall({
        events: [{ eventId: 'E1', sequence: 5, type: 'NOT_A_VALID_EVENT' }],
      }),
      makeValidCall({ transcript: [] }),
    ];

    for (const payload of badPayloads) {
      const res = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 400);
      const errBody = await res.json();
      assert.equal(errBody.error.code, 'INVALID_CALL_INPUT');
    }
  } finally {
    await ctx.close();
  }
});

test('POST /api/v1/audit rejects malformed JSON (400) and oversized payload (413)', async () => {
  const ctx = await startTestServer({ env: { REQUEST_BODY_LIMIT: '1kb' } });
  try {
    const malformedRes = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"callId": "BROKEN",',
    });
    assert.equal(malformedRes.status, 400);
    const malformedBody = await malformedRes.json();
    assert.equal(malformedBody.error.code, 'MALFORMED_JSON');

    const oversizedRes = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        makeValidCall({
          transcript: [
            { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'x'.repeat(2500) },
          ],
        })
      ),
    });
    assert.equal(oversizedRes.status, 413);
    const oversizedBody = await oversizedRes.json();
    assert.equal(oversizedBody.error.code, 'PAYLOAD_TOO_LARGE');
  } finally {
    await ctx.close();
  }
});

test('POST /api/v1/audit/batch handles valid batch, mixed valid/invalid items, empty batch, and oversized batch', async () => {
  const ctx = await startTestServer({ env: { MAX_BATCH_SIZE: '3' } });
  try {
    // Empty batch rejected
    const emptyRes = await fetch(`${ctx.baseUrl}/api/v1/audit/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ calls: [] }),
    });
    assert.equal(emptyRes.status, 400);

    // Oversized batch rejected
    const bigRes = await fetch(`${ctx.baseUrl}/api/v1/audit/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        calls: [makeValidCall(), makeValidCall(), makeValidCall(), makeValidCall()],
      }),
    });
    assert.equal(bigRes.status, 400);
    assert.equal((await bigRes.json()).error.code, 'BATCH_TOO_LARGE');

    // Mixed valid + invalid batch preserves ordering and isolates invalid call
    const mixedRes = await fetch(`${ctx.baseUrl}/api/v1/audit/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        calls: [
          makeValidCall({ callId: 'BATCH-1' }),
          { callId: 'BATCH-BAD', agentId: 'A1', transcript: [] },
          makeValidCall({
            callId: 'BATCH-3',
            transcript: [
              { turnId: 'T1', sequence: 1, speaker: 'agent', text: 'Tell me your OTP now.' },
            ],
            events: [],
          }),
        ],
      }),
    });

    assert.equal(mixedRes.status, 200);
    const batchBody = await mixedRes.json();
    assert.equal(batchBody.summary.totalItems, 3);
    assert.equal(batchBody.summary.auditedCount, 2);
    assert.equal(batchBody.summary.invalidCount, 1);
    assert.equal(batchBody.summary.failCount, 1);
    assert.equal(batchBody.summary.reviewCount, 1);
    assert.equal(batchBody.results[0].callId, 'BATCH-1');
    assert.equal(batchBody.results[1].outcome, 'INVALID_INPUT');
    assert.equal(batchBody.results[2].report.status, 'FAIL');
  } finally {
    await ctx.close();
  }
});

test('GET /api/v1/audits/:auditId retrieves stored audit report and returns 404 for unknown ID', async () => {
  const ctx = await startTestServer();
  try {
    const postRes = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeValidCall({ callId: 'CALL-LOOKUP-1' })),
    });
    const created = await postRes.json();

    const getRes = await fetch(`${ctx.baseUrl}/api/v1/audits/${created.auditId}`);
    assert.equal(getRes.status, 200);
    assert.deepEqual(await getRes.json(), created);

    const missingRes = await fetch(`${ctx.baseUrl}/api/v1/audits/nonexistent-audit-id`);
    assert.equal(missingRes.status, 404);
    assert.equal((await missingRes.json()).error.code, 'AUDIT_NOT_FOUND');
  } finally {
    await ctx.close();
  }
});

test('GET /api/v1/metrics and GET /api/v1/policies reflect actual operations and active catalogue', async () => {
  const ctx = await startTestServer();
  try {
    await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeValidCall({ callId: 'CALL-MET-1' })),
    });

    const metricsRes = await fetch(`${ctx.baseUrl}/api/v1/metrics`);
    assert.equal(metricsRes.status, 200);
    const metrics = await metricsRes.json();
    assert.equal(metrics.counters.submittedAuditRequests, 1);
    assert.equal(metrics.counters.completedAudits, 1);
    assert.equal(metrics.counters.reviewCount, 1);
    assert.equal(metrics.latencyMs.engineProcessing.sampleCount, 1);
    assert.equal(metrics.latencyMs.engineProcessing.p95Ms, null);

    const polRes = await fetch(`${ctx.baseUrl}/api/v1/policies`);
    assert.equal(polRes.status, 200);
    const policies = await polRes.json();
    assert.equal(policies.version, '1.0.0');
    assert.deepEqual(
      policies.policies.map((p) => p.policyId),
      ['P01', 'P02', 'P03', 'P04', 'P05', 'P06']
    );
  } finally {
    await ctx.close();
  }
});

test('HTTP clients cannot arbitrarily trigger paid live execution or expose secrets/stack traces on internal errors', async () => {
  let geminiCalled = false;
  const ctxOffline = await startTestServer({
    env: {
      AUDIT_MODE: 'offline',
      GEMINI_API_KEY: 'AIzaSyDoNotExposeInErrors987654',
    },
    semanticOverrides: {
      generateContent: async () => {
        geminiCalled = true;
        return {};
      },
    },
  });

  try {
    const res = await fetch(`${ctxOffline.baseUrl}/api/v1/audit?mode=live`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...makeValidCall({ callId: 'CALL-NO-LIVE-OVERRIDE' }),
        mode: 'live',
        auditMode: 'live',
        apiKey: 'client-injected-key',
      }),
    });
    assert.equal(res.status, 200);
    const report = await res.json();
    assert.equal(report.evaluationMode, 'offline');
    assert.equal(geminiCalled, false);
  } finally {
    await ctxOffline.close();
  }

  const ctxErr = await startTestServer({
    auditRunner: async () => {
      throw new Error('Crash with secret AIzaSyLeakAttempt1234567890');
    },
  });
  try {
    const errRes = await fetch(`${ctxErr.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeValidCall({ callId: 'CALL-INTERNAL-ERR' })),
    });
    assert.equal(errRes.status, 500);
    const bodyText = await errRes.text();
    assert.equal(bodyText.includes('AIzaSyLeakAttempt'), false);
    assert.equal(bodyText.includes('at auditRunner'), false);
  } finally {
    await ctxErr.close();
  }
});

test('independent Express app instances maintain isolated stores and metrics', async () => {
  const ctxA = await startTestServer();
  const ctxB = await startTestServer();
  try {
    const resA = await fetch(`${ctxA.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeValidCall({ callId: 'CALL-APP-A' })),
    });
    const reportA = await resA.json();

    const lookupInB = await fetch(`${ctxB.baseUrl}/api/v1/audits/${reportA.auditId}`);
    assert.equal(lookupInB.status, 404);

    const metricsB = await (await fetch(`${ctxB.baseUrl}/api/v1/metrics`)).json();
    assert.equal(metricsB.counters.completedAudits, 0);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

test('unknown route returns sanitized 404 ROUTE_NOT_FOUND with correlationId', async () => {
  const ctx = await startTestServer();
  try {
    const res = await fetch(`${ctx.baseUrl}/api/v1/unknown`, {
      headers: { 'x-request-id': 'req-trace-404' },
    });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('x-request-id'), 'req-trace-404');
    const body = await res.json();
    assert.equal(body.error.code, 'ROUTE_NOT_FOUND');
    assert.equal(body.error.correlationId, 'req-trace-404');
  } finally {
    await ctx.close();
  }
});

test('POST /api/v1/audit handles Idempotency-Key reuse (200) and conflict (409) over HTTP', async () => {
  const ctx = await startTestServer();
  try {
    const call = makeValidCall({ callId: 'CALL-HTTP-IDEM-1' });
    const first = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': 'http-key-1',
      },
      body: JSON.stringify(call),
    });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-idempotency-reused'), 'false');
    const r1 = await first.json();

    const replay = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': 'http-key-1',
      },
      body: JSON.stringify(call),
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get('x-idempotency-reused'), 'true');
    const r2 = await replay.json();
    assert.equal(r1.auditId, r2.auditId);

    const conflict = await fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': 'http-key-1',
      },
      body: JSON.stringify(makeValidCall({ callId: 'CALL-HTTP-IDEM-2' })),
    });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error.code, 'IDEMPOTENCY_CONFLICT');
  } finally {
    await ctx.close();
  }
});

test('POST /api/v1/audit returns 503 AUDIT_QUEUE_OVERLOADED when pending queue is saturated', async () => {
  let resolveHold;
  const holdPromise = new Promise((resolve) => {
    resolveHold = resolve;
  });
  let resolveFirstActive;
  const firstActive = new Promise((resolve) => {
    resolveFirstActive = resolve;
  });
  let resolveSecondQueued;
  const secondQueued = new Promise((resolve) => {
    resolveSecondQueued = resolve;
  });

  const metricsService = createMetricsService();
  const rawProcessor = createBatchProcessor({
    maxConcurrency: 1,
    maxPending: 1,
    metricsService,
  });
  let submitCount = 0;
  const trackedProcessor = {
    ...rawProcessor,
    submit(fn) {
      submitCount += 1;
      if (submitCount === 2) {
        resolveSecondQueued();
      }
      return rawProcessor.submit(fn);
    },
  };

  const ctx = await startTestServer({
    env: { AUDIT_CONCURRENCY: '1', MAX_PENDING_AUDITS: '1' },
    metricsService,
    batchProcessor: trackedProcessor,
    auditRunner: async (call) => {
      if (call.callId === 'OV-1') {
        resolveFirstActive();
        await holdPromise;
      }
      return {
        auditId: `AUD-${call.callId}`,
        callId: call.callId,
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
        processingDurationMs: 1,
        processingErrors: [],
        auditedAt: '2026-12-06T04:10:00+05:30',
      };
    },
  });

  try {
    const p1 = fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeValidCall({ callId: 'OV-1' })),
    });
    await firstActive;

    const p2 = fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeValidCall({ callId: 'OV-2' })),
    });
    await secondQueued;

    const p3 = fetch(`${ctx.baseUrl}/api/v1/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeValidCall({ callId: 'OV-3' })),
    });
    const r3 = await p3;
    assert.equal(r3.status, 503);
    assert.equal((await r3.json()).error.code, 'AUDIT_QUEUE_OVERLOADED');

    resolveHold();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
  } finally {
    await ctx.close();
  }
});

test('POST /api/v1/audit/batch rejects missing calls field with 400 INVALID_BATCH_REQUEST', async () => {
  const ctx = await startTestServer();
  try {
    const res = await fetch(`${ctx.baseUrl}/api/v1/audit/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [] }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_BATCH_REQUEST');
  } finally {
    await ctx.close();
  }
});
