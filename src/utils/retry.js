const TRANSIENT_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);
const PERMANENT_STATUS_CODES = new Set([400, 401, 403, 404, 422]);

const TRANSIENT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ABORT_ERR',
]);

/**
 * Classifies an external SDK/network error as transient (retryable) or permanent.
 */
export function classifyExternalError(error) {
  const status =
    typeof error?.status === 'number'
      ? error.status
      : typeof error?.statusCode === 'number'
        ? error.statusCode
        : null;

  const message = String(error?.message || '');
  const code = String(error?.code || error?.cause?.code || '');

  if (error?.name === 'TimeoutError' || error?.code === 'DEADLINE_EXCEEDED') {
    return {
      retryable: true,
      code: 'LLM_TIMEOUT',
      category: 'timeout',
    };
  }

  if (status !== null) {
    if (TRANSIENT_STATUS_CODES.has(status)) {
      return {
        retryable: true,
        code: status === 429 ? 'LLM_RATE_LIMITED' : `LLM_HTTP_${status}`,
        category: status === 429 ? 'rate_limit' : 'server_error',
      };
    }
    if (PERMANENT_STATUS_CODES.has(status)) {
      const isAuth =
        status === 401 ||
        status === 403 ||
        /api key|unauthorized|permission|unauthenticated/i.test(message);
      const isModel =
        status === 404 ||
        /model.*not found|unsupported model|not supported for generatecontent/i.test(message);
      return {
        retryable: false,
        code: isAuth
          ? 'LLM_AUTH_ERROR'
          : isModel
            ? 'LLM_MODEL_UNAVAILABLE'
            : `LLM_HTTP_${status}`,
        category: isAuth ? 'auth' : isModel ? 'model' : 'bad_request',
      };
    }
  }

  if (/api[_ ]?key|unauthenticated|permission denied|invalid authentication/i.test(message)) {
    return { retryable: false, code: 'LLM_AUTH_ERROR', category: 'auth' };
  }

  if (/model.*not found|unsupported model|is not found for api version/i.test(message)) {
    return { retryable: false, code: 'LLM_MODEL_UNAVAILABLE', category: 'model' };
  }

  if (
    TRANSIENT_ERROR_CODES.has(code) ||
    /rate limit|quota|resource exhausted|429|timeout|timed out|network|econnreset|fetch failed|temporarily unavailable/i.test(
      message
    )
  ) {
    return {
      retryable: true,
      code: /429|rate limit|quota|resource exhausted/i.test(message)
        ? 'LLM_RATE_LIMITED'
        : 'LLM_TRANSIENT_ERROR',
      category: 'transient',
    };
  }

  return {
    retryable: false,
    code: 'LLM_PERMANENT_ERROR',
    category: 'permanent',
  };
}

/**
 * Strips any API key substrings or noisy multi-line dumps from error messages.
 */
export function sanitizeErrorMessage(error, secretValues = []) {
  let msg = String(error?.message || 'External LLM request failed');
  for (const secret of secretValues) {
    if (typeof secret === 'string' && secret.length >= 4) {
      msg = msg.split(secret).join('[REDACTED_KEY]');
    }
  }
  msg = msg.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]');
  return msg.slice(0, 400);
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Operation aborted by deadline'), { code: 'DEADLINE_EXCEEDED' }));
      return;
    }
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('Operation aborted by deadline'), { code: 'DEADLINE_EXCEEDED' }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Executes an async operation with bounded per-attempt timeout, total evaluation deadline,
 * exponential backoff, jitter, and transient/permanent error differentiation.
 *
 * Note: Client-side AbortSignal stops local waiting and prevents overlapping retries,
 * though the underlying @google/genai server request may continue remotely once dispatched.
 */
export async function executeWithRetryAndTimeout(operation, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15000;
  const maxRetries = options.maxRetries ?? 2;
  const totalDeadlineMs = options.totalDeadlineMs ?? timeoutMs * (maxRetries + 1);
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 4000;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const randomFn = options.randomFn ?? Math.random;

  const startedAt = Date.now();
  const overallDeadlineAt = startedAt + totalDeadlineMs;
  const maxAttempts = 1 + Math.max(0, maxRetries);

  let attempts = 0;
  let lastError = null;
  let lastClassification = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remainingTotalMs = overallDeadlineAt - Date.now();
    if (remainingTotalMs <= 0) {
      lastError = Object.assign(new Error('Total LLM evaluation deadline exceeded'), {
        code: 'DEADLINE_EXCEEDED',
      });
      lastClassification = classifyExternalError(lastError);
      break;
    }

    attempts = attempt;
    const attemptTimeoutMs = Math.min(timeoutMs, remainingTotalMs);
    const attemptController = new AbortController();
    let timer = null;
    let timedOut = false;

    try {
      const attemptPromise = Promise.resolve(
        operation({
          attempt,
          abortSignal: attemptController.signal,
          timeoutMs: attemptTimeoutMs,
          remainingTotalMs,
        })
      );

      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          attemptController.abort();
          reject(
            Object.assign(new Error(`LLM request timed out after ${attemptTimeoutMs}ms`), {
              code: 'DEADLINE_EXCEEDED',
              name: 'TimeoutError',
            })
          );
        }, attemptTimeoutMs);
      });

      const result = await Promise.race([attemptPromise, timeoutPromise]);
      clearTimeout(timer);

      return {
        ok: true,
        result,
        attempts,
        retryCount: attempts - 1,
      };
    } catch (error) {
      clearTimeout(timer);
      if (timedOut) {
        lastError = Object.assign(
          new Error(`LLM request timed out after ${attemptTimeoutMs}ms`),
          { code: 'DEADLINE_EXCEEDED', name: 'TimeoutError' }
        );
      } else {
        lastError = error;
      }
      lastClassification = classifyExternalError(lastError);

      if (!lastClassification.retryable || attempt >= maxAttempts) {
        break;
      }

      const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = expDelay * jitterRatio * randomFn();
      const plannedDelay = Math.round(expDelay + jitter);
      const remainingAfterError = overallDeadlineAt - Date.now();

      if (remainingAfterError <= 10) {
        lastError = Object.assign(
          new Error('Total LLM evaluation deadline exceeded before retry backoff'),
          { code: 'DEADLINE_EXCEEDED', name: 'TimeoutError' }
        );
        lastClassification = classifyExternalError(lastError);
        break;
      }

      const boundedDelay = Math.min(plannedDelay, Math.max(1, remainingAfterError - 1));
      try {
        await sleepFn(boundedDelay);
      } catch (sleepError) {
        lastError = sleepError;
        lastClassification = classifyExternalError(sleepError);
        break;
      }
    }
  }

  return {
    ok: false,
    error: lastError,
    classification: lastClassification || {
      retryable: false,
      code: 'LLM_UNKNOWN_ERROR',
      category: 'unknown',
    },
    attempts,
    retryCount: Math.max(0, attempts - 1),
  };
}
