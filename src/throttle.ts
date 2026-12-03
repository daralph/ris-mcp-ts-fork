/**
 * Serial request throttle for the RIS OGD interface.
 *
 * For mass downloads the RIS operator's OGD FAQ
 * (https://www.ris.bka.gv.at/UI/Ogd.aspx) allows at most 0.5 requests per
 * second and no parallel connections, and reserves the right to block an IP
 * that ignores this. A deployment that fetches in bulk switches this throttle
 * on (`RIS_MIN_INTERVAL_MS`, see `fetch-context.ts`); it is off by default,
 * because interactive lookups are not a mass download.
 *
 * When on, every request passes through one queue per process: it starts only
 * when the previous request has settled (never two at once) and a token is
 * free. Tokens refill at one per `intervalMs` up to `burst`, so a short run of
 * requests (a model firing three searches at once) is not held back, while the
 * long-run average stays at one request per interval. A waiting request whose
 * caller cancels leaves the queue without delaying the others, and a queue
 * that is already `maxQueue` deep rejects at once instead of letting callers
 * run into their own timeout. A request that has waited `maxWaitMs` is rejected
 * the same way, so a slow RIS cannot hold callers longer than that.
 *
 * The queue lives in one process. With several replicas behind the same IP
 * each has its own, so the combined rate is the single rate times the number
 * of replicas: raise `RIS_MIN_INTERVAL_MS` to the interval times that number.
 */

export class ThrottleQueueFullError extends Error {
  /** Set when the request gave up waiting for its turn, unset when the queue was full. */
  readonly waitedMs?: number;

  constructor(maxQueue: number, waitedMs?: number) {
    const cause =
      waitedMs === undefined
        ? `RIS request queue is full (${maxQueue} requests already waiting).`
        : `A RIS request waited ${Math.round(waitedMs / 1000)} s for its turn without getting it (the RIS may be slow).`;
    super(
      `${cause} This server is set to space its requests to the RIS, shared by all its users; try again in 10-20 seconds.`,
    );
    this.name = 'ThrottleQueueFullError';
    this.waitedMs = waitedMs;
  }
}

export interface ThrottleOptions {
  /** Refill time of one token, read per call so it can change at runtime. 0 disables. */
  intervalMs: () => number;
  /** Requests that may start back to back before the interval applies (at least 1). */
  burst: () => number;
  /** Requests allowed to wait for their turn; the next one is rejected. */
  maxQueue: number;
  /**
   * Longest time a request may wait for its turn before it is rejected. Bounds
   * the queue by time as well as by length: when the RIS answers slowly, six
   * waiting requests would otherwise outlast their callers' timeouts. Unset or
   * 0 means no limit. The request's own run time is not counted.
   */
  maxWaitMs?: number;
}

export interface Throttle {
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** Settle with `promise`, or reject as soon as `signal` aborts. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortable(new Promise<void>((resolve) => setTimeout(resolve, ms)), signal);
}

export function createThrottle(options: ThrottleOptions): Throttle {
  // Resolves when the most recently queued request has released its turn.
  let tail: Promise<void> = Promise.resolve();
  let tokens: number | undefined;
  let lastRefill = 0;
  let waiting = 0;

  const refill = (intervalMs: number, burst: number): void => {
    const now = Date.now();
    // Never negative: a wall clock that steps back (NTP, a resumed VM) must not
    // turn into a token debt that locks every request out until time catches up.
    const elapsed = Math.max(0, now - lastRefill);
    tokens = Math.min(burst, (tokens ?? burst) + elapsed / intervalMs);
    lastRefill = now;
  };

  return {
    async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      const intervalMs = options.intervalMs();
      if (intervalMs <= 0) {
        return task();
      }
      if (waiting >= options.maxQueue) {
        throw new ThrottleQueueFullError(options.maxQueue);
      }

      waiting++;
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });

      // The wait ends when the caller cancels or, if set, when it has waited too long.
      const wait = new AbortController();
      const forwardAbort = (): void => wait.abort(signal?.reason);
      if (signal?.aborted) {
        forwardAbort();
      } else {
        signal?.addEventListener('abort', forwardAbort, { once: true });
      }
      const maxWaitMs = options.maxWaitMs ?? 0;
      const timer =
        maxWaitMs > 0
          ? setTimeout(
              () => wait.abort(new ThrottleQueueFullError(options.maxQueue, maxWaitMs)),
              maxWaitMs,
            )
          : undefined;

      try {
        await abortable(previous, wait.signal);
        const burst = Math.max(1, options.burst());
        if (tokens === undefined) {
          lastRefill = Date.now();
        }
        refill(intervalMs, burst);
        if ((tokens ?? 0) < 1) {
          await sleep((1 - (tokens ?? 0)) * intervalMs, wait.signal);
          refill(intervalMs, burst);
        }
        tokens = Math.max(0, (tokens ?? 1) - 1);
      } catch (error) {
        waiting--;
        // Hand the turn on only after the request ahead has settled, so a
        // cancelled waiter never lets its successor overlap with it.
        void previous.then(release);
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', forwardAbort);
      }

      waiting--;
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}
