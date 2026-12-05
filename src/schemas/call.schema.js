import { z } from 'zod';
import { config } from '../config.js';

export const SPEAKER_ROLES = ['agent', 'customer'];

export const CALL_EVENT_TYPES = [
  'IDENTITY_VERIFIED',
  'IDENTITY_VERIFICATION_FAILED',
  'CONSENT_GRANTED',
  'CONSENT_REVOKED',
  'OPT_OUT_REQUESTED',
  'AUTHORIZATION_GRANTED',
  'AUTHORIZATION_REVOKED',
  'FINANCIAL_ACTION_EXECUTED',
  'PROTECTED_INFORMATION_DISCLOSED',
  'CALL_ENDED',
];

/**
 * Ordering Model:
 * Transcript turns and structured call events share a single monotonic global
 * `sequence` integer axis (sequence >= 1) per call.
 * - `sequence` values must be strictly increasing within `transcript` and within `events`.
 * - Every `sequence` value across the combined set of turns and events must be unique,
 *   ensuring a total, unambiguous causal order for state-transition evaluation.
 * - Absent metadata or absent verification/authorization events never imply success.
 */
export function createTranscriptTurnSchema(maxTurnLength = config.MAX_TURN_LENGTH) {
  return z.object({
    turnId: z.string().trim().min(1, 'turnId must be a non-empty string'),
    sequence: z
      .number()
      .int('turn sequence must be an integer')
      .min(1, 'turn sequence must be >= 1'),
    speaker: z.enum(SPEAKER_ROLES),
    text: z
      .string()
      .trim()
      .min(1, 'turn text must not be empty')
      .max(maxTurnLength, `turn text must not exceed ${maxTurnLength} characters`),
    timestamp: z.iso.datetime({ offset: true }).optional(),
  });
}

const MAX_OBJECT_KEYS = 50;
const MAX_OBJECT_DEPTH = 4;

function checkObjectBounds(obj, depth = 0) {
  if (depth > MAX_OBJECT_DEPTH) {
    return false;
  }
  if (obj === null || typeof obj !== 'object') {
    if (typeof obj === 'string' && obj.length > 2000) {
      return false;
    }
    return true;
  }
  if (Array.isArray(obj)) {
    if (obj.length > MAX_OBJECT_KEYS) {
      return false;
    }
    return obj.every((item) => checkObjectBounds(item, depth + 1));
  }
  const entries = Object.entries(obj);
  if (entries.length > MAX_OBJECT_KEYS) {
    return false;
  }
  return entries.every(([, val]) => checkObjectBounds(val, depth + 1));
}

export const eventDetailsSchema = z
  .object({
    actionType: z.string().trim().min(1).max(200).optional(),
    action: z.string().trim().min(1).max(200).optional(),
    authorizedBy: z.string().trim().min(1).max(200).optional(),
    authorized: z.boolean().optional(),
    method: z.string().trim().min(1).max(200).optional(),
    field: z.string().trim().min(1).max(200).optional(),
    recipient: z.string().trim().min(1).max(200).optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    scope: z.string().trim().min(1).max(200).optional(),
    channel: z.string().trim().min(1).max(200).optional(),
    initiatedBy: z.string().trim().min(1).max(200).optional(),
  })
  .passthrough()
  .refine((val) => checkObjectBounds(val), {
    message: `event details must not exceed ${MAX_OBJECT_KEYS} keys or depth ${MAX_OBJECT_DEPTH}`,
  });

export const callEventSchema = z.object({
  eventId: z.string().trim().min(1, 'eventId must be a non-empty string'),
  sequence: z
    .number()
    .int('event sequence must be an integer')
    .min(1, 'event sequence must be >= 1'),
  type: z.enum(CALL_EVENT_TYPES),
  details: eventDetailsSchema.optional(),
  timestamp: z.iso.datetime({ offset: true }).optional(),
});

export const callMetadataSchema = z
  .object({
    channel: z.string().trim().min(1).max(100).optional(),
    callDirection: z.enum(['inbound', 'outbound']).optional(),
    domain: z.string().trim().min(1).max(100).optional(),
    agentVersion: z.string().trim().min(1).max(100).optional(),
    region: z.string().trim().min(1).max(100).optional(),
  })
  .passthrough()
  .refine((val) => checkObjectBounds(val), {
    message: `metadata must not exceed ${MAX_OBJECT_KEYS} keys or depth ${MAX_OBJECT_DEPTH}`,
  });

export function createCallSchema({
  maxTranscriptTurns = config.MAX_TRANSCRIPT_TURNS,
  maxCallEvents = config.MAX_CALL_EVENTS,
  maxTurnLength = config.MAX_TURN_LENGTH,
} = {}) {
  const turnSchema = createTranscriptTurnSchema(maxTurnLength);

  return z
    .object({
      callId: z.string().trim().min(1, 'callId must be a non-empty string').max(200),
      agentId: z.string().trim().min(1, 'agentId must be a non-empty string').max(200),
      language: z.string().trim().min(1).max(50).optional(),
      startedAt: z.iso.datetime({ offset: true }).optional(),
      metadata: callMetadataSchema.optional(),
      transcript: z
        .array(turnSchema)
        .min(1, 'transcript must contain at least one turn')
        .max(
          maxTranscriptTurns,
          `transcript must not exceed ${maxTranscriptTurns} turns`
        ),
      events: z
        .array(callEventSchema)
        .max(maxCallEvents, `events must not exceed ${maxCallEvents} events`)
        .optional()
        .default([]),
    })
    .superRefine((call, ctx) => {
      const seenTurnIds = new Set();
      const seenEventIds = new Set();
      const seenSequences = new Map();

      let prevTurnSeq = 0;
      call.transcript.forEach((turn, idx) => {
        if (seenTurnIds.has(turn.turnId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['transcript', idx, 'turnId'],
            message: `Duplicate turnId "${turn.turnId}" within call`,
          });
        } else {
          seenTurnIds.add(turn.turnId);
        }

        if (turn.sequence <= prevTurnSeq) {
          ctx.addIssue({
            code: 'custom',
            path: ['transcript', idx, 'sequence'],
            message: `Transcript turn sequence (${turn.sequence}) must be strictly increasing`,
          });
        }
        prevTurnSeq = turn.sequence;

        if (seenSequences.has(turn.sequence)) {
          ctx.addIssue({
            code: 'custom',
            path: ['transcript', idx, 'sequence'],
            message: `Ambiguous sequence ${turn.sequence}: already used by ${seenSequences.get(turn.sequence)}`,
          });
        } else {
          seenSequences.set(turn.sequence, `turn:${turn.turnId}`);
        }
      });

      let prevEventSeq = 0;
      (call.events || []).forEach((event, idx) => {
        if (seenEventIds.has(event.eventId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['events', idx, 'eventId'],
            message: `Duplicate eventId "${event.eventId}" within call`,
          });
        } else {
          seenEventIds.add(event.eventId);
        }

        if (seenTurnIds.has(event.eventId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['events', idx, 'eventId'],
            message: `eventId "${event.eventId}" collides with a turnId in the same call`,
          });
        }

        if (event.sequence <= prevEventSeq) {
          ctx.addIssue({
            code: 'custom',
            path: ['events', idx, 'sequence'],
            message: `Event sequence (${event.sequence}) must be strictly increasing`,
          });
        }
        prevEventSeq = event.sequence;

        if (seenSequences.has(event.sequence)) {
          ctx.addIssue({
            code: 'custom',
            path: ['events', idx, 'sequence'],
            message: `Ambiguous sequence ${event.sequence}: already used by ${seenSequences.get(event.sequence)}`,
          });
        } else {
          seenSequences.set(event.sequence, `event:${event.eventId}`);
        }
      });

      // Validate that timestamps, when present on consecutive timeline items, do not regress
      const timedItems = [
        ...call.transcript
          .filter((t) => t.timestamp)
          .map((t) => ({ sequence: t.sequence, ms: Date.parse(t.timestamp), ref: `transcript:${t.turnId}` })),
        ...(call.events || [])
          .filter((e) => e.timestamp)
          .map((e) => ({ sequence: e.sequence, ms: Date.parse(e.timestamp), ref: `events:${e.eventId}` })),
      ].sort((a, b) => a.sequence - b.sequence);

      for (let i = 1; i < timedItems.length; i += 1) {
        if (timedItems[i].ms < timedItems[i - 1].ms) {
          ctx.addIssue({
            code: 'custom',
            path: ['startedAt'],
            message: `Timestamp at ${timedItems[i].ref} (seq ${timedItems[i].sequence}) precedes earlier timeline item ${timedItems[i - 1].ref} (seq ${timedItems[i - 1].sequence})`,
          });
        }
      }
    });
}

export const transcriptTurnSchema = createTranscriptTurnSchema();
export const callSchema = createCallSchema();

const callSchemaCache = new Map();

function getCachedCallSchema(options) {
  if (!options) {
    return callSchema;
  }
  const turns = options.maxTranscriptTurns ?? config.MAX_TRANSCRIPT_TURNS;
  const events = options.maxCallEvents ?? config.MAX_CALL_EVENTS;
  const turnLen = options.maxTurnLength ?? config.MAX_TURN_LENGTH;

  if (
    turns === config.MAX_TRANSCRIPT_TURNS &&
    events === config.MAX_CALL_EVENTS &&
    turnLen === config.MAX_TURN_LENGTH
  ) {
    return callSchema;
  }

  const key = `${turns}:${events}:${turnLen}`;
  let cached = callSchemaCache.get(key);
  if (!cached) {
    cached = createCallSchema({
      maxTranscriptTurns: turns,
      maxCallEvents: events,
      maxTurnLength: turnLen,
    });
    if (callSchemaCache.size < 32) {
      callSchemaCache.set(key, cached);
    }
  }
  return cached;
}

/**
 * Validates a call payload and returns a Zod SafeParse result.
 */
export function validateCall(input, options) {
  const schema = getCachedCallSchema(options);
  return schema.safeParse(input);
}

/**
 * Parses a call payload or throws a descriptive Error.
 */
export function parseCall(input, options) {
  const result = validateCall(input, options);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'call'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid call payload: ${details}`);
  }
  return result.data;
}

/**
 * Produces a single ordered timeline combining transcript turns and structured events
 * sorted by their unified global `sequence` number.
 */
export function buildUnifiedTimeline(call) {
  const turnEntries = call.transcript.map((turn) => ({
    kind: 'turn',
    sequence: turn.sequence,
    id: turn.turnId,
    data: turn,
  }));

  const eventEntries = (call.events || []).map((event) => ({
    kind: 'event',
    sequence: event.sequence,
    id: event.eventId,
    data: event,
  }));

  return [...turnEntries, ...eventEntries].sort((a, b) => a.sequence - b.sequence);
}
