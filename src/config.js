import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true });

const emptyToUndefined = (value) => {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
};

const optionalString = () =>
  z.preprocess(emptyToUndefined, z.string().trim().min(1).optional());

const boundedInt = (name, defaultValue, min, max) =>
  z.preprocess(
    emptyToUndefined,
    z.coerce
      .number({
        invalid_type_error: `${name} must be a valid number`,
      })
      .int(`${name} must be an integer`)
      .min(min, `${name} must be at least ${min}`)
      .max(max, `${name} must be at most ${max}`)
      .default(defaultValue)
  );

export const envSchema = z
  .object({
    PORT: boundedInt('PORT', 3000, 1, 65535),
    NODE_ENV: z.preprocess(
      emptyToUndefined,
      z.enum(['development', 'test', 'production']).default('development')
    ),
    AUDIT_MODE: z.preprocess(
      emptyToUndefined,
      z.enum(['offline', 'live']).default('offline')
    ),
    GEMINI_API_KEY: optionalString(),
    GEMINI_MODEL: optionalString(),
    AUDIT_CONCURRENCY: boundedInt('AUDIT_CONCURRENCY', 5, 1, 100),
    MAX_BATCH_SIZE: boundedInt('MAX_BATCH_SIZE', 100, 1, 10000),
    MAX_TRANSCRIPT_TURNS: boundedInt('MAX_TRANSCRIPT_TURNS', 200, 1, 2000),
    MAX_CALL_EVENTS: boundedInt('MAX_CALL_EVENTS', 500, 1, 5000),
    MAX_TURN_LENGTH: boundedInt('MAX_TURN_LENGTH', 4000, 1, 50000),
    LLM_TIMEOUT_MS: boundedInt('LLM_TIMEOUT_MS', 15000, 100, 300000),
    LLM_MAX_RETRIES: boundedInt('LLM_MAX_RETRIES', 2, 0, 10),
    MAX_PENDING_AUDITS: boundedInt('MAX_PENDING_AUDITS', 500, 1, 50000),
    REQUEST_BODY_LIMIT: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .regex(/^\d+(?:b|kb|mb)$/i, 'REQUEST_BODY_LIMIT must be a size like 512kb or 1mb')
        .default('1mb')
    ),
    AUDIT_STORE_MAX_RECORDS: boundedInt('AUDIT_STORE_MAX_RECORDS', 5000, 1, 100000),
    IDEMPOTENCY_TTL_MS: boundedInt('IDEMPOTENCY_TTL_MS', 86400000, 1000, 604800000),
    SHUTDOWN_TIMEOUT_MS: boundedInt('SHUTDOWN_TIMEOUT_MS', 5000, 100, 60000),
    AUDIT_STORE_PERSIST_PATH: optionalString(),
    LOG_LEVEL: z.preprocess(
      emptyToUndefined,
      z.enum(['debug', 'info', 'warn', 'error']).default('info')
    ),
  })
  .superRefine((data, ctx) => {
    if (data.AUDIT_MODE === 'live') {
      if (!data.GEMINI_API_KEY) {
        ctx.addIssue({
          code: 'custom',
          path: ['GEMINI_API_KEY'],
          message: 'GEMINI_API_KEY is required when AUDIT_MODE is set to "live"',
        });
      }
      if (!data.GEMINI_MODEL) {
        ctx.addIssue({
          code: 'custom',
          path: ['GEMINI_MODEL'],
          message: 'GEMINI_MODEL must be explicitly configured when AUDIT_MODE is set to "live"',
        });
      }
    }
  });

/**
 * Parses and validates runtime configuration from an environment dictionary.
 * Never exposes secret values in validation error messages.
 */
export function loadConfig(env = process.env) {
  const result = envSchema.safeParse(env);

  if (!result.success) {
    const formattedIssues = result.error.issues
      .map((issue) => {
        const key = issue.path.length > 0 ? issue.path.join('.') : 'CONFIG';
        return `- ${key}: ${issue.message}`;
      })
      .join('\n');

    throw new Error(`Invalid VoiceGuard AI configuration:\n${formattedIssues}`);
  }

  return Object.freeze({
    ...result.data,
    isLiveMode: result.data.AUDIT_MODE === 'live',
    isOfflineMode: result.data.AUDIT_MODE === 'offline',
  });
}

export const config = loadConfig(process.env);
