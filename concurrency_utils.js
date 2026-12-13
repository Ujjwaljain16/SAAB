/**
 * Typed deadline error thrown when an operation exceeds its wall-clock budget.
 */
export class ProblemTimeoutError extends Error {
  constructor(label, timeoutMs) {
    super(`Timed out on "${label}" after ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'ProblemTimeoutError';
    this.code = 'PROBLEM_TIMEOUT';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Coalesces concurrent async invocations (e.g. multi-worker session re-auth)
 * so only one leader executes `runnerFn` while concurrent callers await the
 * same in-flight promise. Cleans up on both resolve and reject.
 */
export function createCoalescedRunner(runnerFn) {
  let inFlight = null;

  return async (...args) => {
    if (inFlight) {
      await inFlight;
      return { leader: false };
    }

    inFlight = (async () => {
      try {
        return await runnerFn(...args);
      } finally {
        inFlight = null;
      }
    })();

    const result = await inFlight;
    return { leader: true, result };
  };
}

/**
 * Executes `workFn()` under an unref'd wall-clock timeout. Invokes `onTimeout`
 * (e.g., to close a stuck Playwright page so underlying promises reject cleanly)
 * before rejecting with ProblemTimeoutError.
 */
export async function runWithDeadline(workFn, { timeoutMs, label = 'task', onTimeout = null } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return workFn();
  }

  let timer = null;

  const workPromise = Promise.resolve().then(() => workFn());
  // Prevent unhandled rejection if workFn settles after deadline rejection
  workPromise.catch(() => {});

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(async () => {
      if (typeof onTimeout === 'function') {
        try { await onTimeout(); } catch {}
      }
      reject(new ProblemTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Emits a structured IPC telemetry/progress event to the parent UI server when
 * running as a forked child process.
 */
export function emitRunnerEvent(type, payload) {
  if (typeof process.send === 'function') {
    try {
      process.send({ type, timestamp: Date.now(), payload });
    } catch {
      // Best-effort IPC: never fail runner execution if parent channel closed
    }
  }
}

/**
 * Creates a per-run worker status reporter with monotonic per-worker sequence numbers.
 */
export function createWorkerReporter(runId) {
  const seqMap = new Map();
  return function reportWorker(workerId, state, extra = {}) {
    const key = String(workerId);
    const seq = (seqMap.get(key) || 0) + 1;
    seqMap.set(key, seq);
    emitRunnerEvent('worker_update', {
      runId,
      workerId,
      state,
      seq,
      ...extra
    });
  };
}
