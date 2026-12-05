export class OverloadError extends Error {
  constructor(
    code = 'AUDIT_QUEUE_OVERLOADED',
    message = 'Audit processing queue is at capacity; please retry later.',
    statusCode = 503
  ) {
    super(message);
    this.name = 'OverloadError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Globally shared FIFO bounded-concurrency scheduler and queue.
 * Enforces a single process-wide concurrency limit across both single-call
 * and batch audit endpoints.
 *
 * Note: JavaScript async concurrency shares the Node.js event loop for
 * CPU-bound deterministic work while allowing I/O-bound Gemini calls to overlap.
 */
export function createBatchProcessor({
  maxConcurrency = 5,
  maxPending = 500,
  metricsService = null,
} = {}) {
  let activeCount = 0;
  let acceptingWork = true;
  let queue = [];
  let queueHead = 0;
  const drainWaiters = [];

  function pendingCount() {
    return queue.length - queueHead;
  }

  function dequeueNext() {
    if (queueHead >= queue.length) {
      return null;
    }
    const next = queue[queueHead];
    queue[queueHead] = undefined;
    queueHead += 1;
    if (queueHead >= 64 && queueHead * 2 >= queue.length) {
      queue = queue.slice(queueHead);
      queueHead = 0;
    }
    return next;
  }

  function notifyIfDrained() {
    if (activeCount === 0 && pendingCount() === 0) {
      while (drainWaiters.length > 0) {
        const resolve = drainWaiters.shift();
        resolve(true);
      }
    }
  }

  function startTask(item) {
    activeCount += 1;
    metricsService?.observeConcurrency(activeCount);
    const queueWaitMs = Number((performance.now() - item.enqueuedAt).toFixed(3));

    Promise.resolve()
      .then(() => item.taskFn({ queueWaitMs }))
      .then(
        (result) => item.resolve(result),
        (error) => item.reject(error)
      )
      .finally(() => {
        activeCount -= 1;
        pumpQueue();
        notifyIfDrained();
      });
  }

  function pumpQueue() {
    while (activeCount < maxConcurrency && pendingCount() > 0) {
      const next = dequeueNext();
      if (next) {
        startTask(next);
      }
    }
  }

  function submit(taskFn) {
    if (!acceptingWork) {
      metricsService?.recordOverloadRejection();
      return Promise.reject(
        new OverloadError(
          'SERVER_SHUTTING_DOWN',
          'Server is shutting down and not accepting new audit tasks.',
          503
        )
      );
    }

    if (activeCount < maxConcurrency && pendingCount() === 0) {
      return new Promise((resolve, reject) => {
        startTask({
          taskFn,
          resolve,
          reject,
          enqueuedAt: performance.now(),
        });
      });
    }

    if (pendingCount() >= maxPending) {
      metricsService?.recordOverloadRejection();
      return Promise.reject(
        new OverloadError(
          'AUDIT_QUEUE_OVERLOADED',
          `Pending audit queue limit (${maxPending}) reached; rejecting request with backpressure.`,
          503
        )
      );
    }

    return new Promise((resolve, reject) => {
      queue.push({
        taskFn,
        resolve,
        reject,
        enqueuedAt: performance.now(),
      });
    });
  }

  /**
   * Stops accepting new work and waits up to `timeoutMs` for active/queued tasks to finish.
   */
  async function drain(timeoutMs = 5000) {
    acceptingWork = false;
    if (activeCount === 0 && pendingCount() === 0) {
      return { drained: true, remainingActive: 0, remainingQueued: 0 };
    }

    let timer = null;
    const drained = await Promise.race([
      new Promise((resolve) => {
        drainWaiters.push(resolve);
      }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);

    if (timer) {
      clearTimeout(timer);
    }

    return {
      drained,
      remainingActive: activeCount,
      remainingQueued: pendingCount(),
    };
  }

  return {
    submit,
    drain,
    getState() {
      return {
        activeOperations: activeCount,
        pendingOperations: pendingCount(),
        maxConcurrency,
        maxPending,
        acceptingWork,
      };
    },
  };
}
