/**
 * Serial request throttle for the RIS OGD interface.
 *
 * The RIS operator's OGD FAQ (https://www.ris.bka.gv.at/UI/Ogd.aspx) allows at
 * most 0.5 requests per second and no parallel connections, and reserves the
 * right to block an IP that ignores this. A server that fronts many users from
 * one IP (LibreChat, stateless mode) can exceed that easily, because the
 * per-session limit in `http.ts` only bounds one client, not the sum.
 *
 * Every request therefore passes through one queue per process: it starts only
 * when the previous request has settled (never two at once) and a token is
 * free. Tokens refill at one per `intervalMs` up to `burst`, so a short run of
 * requests (a model firing three searches at once) is not held back, while the
 * long-run average stays at one request per interval. A waiting request whose
 * caller cancels leaves the queue without delaying the others, and a queue
 * that is already `maxQueue` deep rejects at once instead of letting callers
 * run into their own timeout.
 */

export class ThrottleQueueFullError extends Error {
  constructor(maxQueue: number) {
    super(
      `RIS request queue is full (${maxQueue} requests already waiting). The Open Government Data interface of the RIS allows only about one request every few seconds, shared by all users of this server; try again in 10-20 seconds.`,
    );
    this.name = 'ThrottleQueueFullError';
  }
}

export interface ThrottleOptions {
  /** Refill time of one token, read per call so it can change at runtime. 0 disables. */
  intervalMs: () => number;
  /** Requests that may start back to back before the interval applies (at least 1). */
  burst: () => number;
  /** Requests allowed to wait for their turn; the next one is rejected. */
  maxQueue: number;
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
    tokens = Math.min(burst, (tokens ?? burst) + (now - lastRefill) / intervalMs);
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

      try {
        await abortable(previous, signal);
        const burst = Math.max(1, options.burst());
        if (tokens === undefined) {
          lastRefill = Date.now();
        }
        refill(intervalMs, burst);
        if ((tokens ?? 0) < 1) {
          await sleep((1 - (tokens ?? 0)) * intervalMs, signal);
          refill(intervalMs, burst);
        }
        tokens = Math.max(0, (tokens ?? 1) - 1);
      } catch (error) {
        waiting--;
        // Hand the turn on only after the request ahead has settled, so a
        // cancelled waiter never lets its successor overlap with it.
        void previous.then(release);
        throw error;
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
