/**
 * Per-call fetch override for RIS requests.
 *
 * The RIS client functions call {@link risFetch} instead of the global `fetch`.
 * A host that embeds the tools (see `library.ts`) runs each tool call inside
 * {@link runWithFetch}, so its fetch — with a shared cache or a global rate
 * limit in front of the RIS — applies to exactly that call. AsyncLocalStorage
 * keeps concurrent calls of different servers apart without threading the
 * function through every client signature.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { createThrottle } from './throttle.js';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const storage = new AsyncLocalStorage<FetchLike>();

/** Runs `fn` with `fetchImpl` as the RIS fetch for everything it awaits. */
export function runWithFetch<T>(
  fetchImpl: FetchLike | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return fetchImpl === undefined ? fn() : storage.run(fetchImpl, fn);
}

/**
 * Average gap between two requests to the RIS, never two at once. The operator's
 * OGD FAQ names 0.5 requests per second for mass downloads; the default is one
 * request per second on average, which a one-minute test against the RIS
 * (60 of 60 answered, no error, no limit header) went through cleanly. A
 * deployment the operator has agreed another rate with the RIS for sets it with
 * `RIS_MIN_INTERVAL_MS` (`0` switches the throttle off: tests, or a deployment
 * the operator has cleared with the RIS). `RIS_BURST` (a number of at least 1,
 * smaller or invalid values mean 1) lets that many requests go out back to back
 * first, so several searches fired at once by a model are not held back.
 */
const DEFAULT_MIN_INTERVAL_MS = 1000;
/** Requests that may start back to back before the interval applies. */
const DEFAULT_BURST = 3;
/** Requests that may wait for their turn. */
const MAX_QUEUE = 6;
/** Longest wait for a turn; leaves room for the 30 s request timeout of the caller. */
const MAX_WAIT_MS = 20_000;

function minIntervalMs(): number {
  const raw = (process.env.RIS_MIN_INTERVAL_MS ?? '').trim();
  return /^\d+$/.test(raw) ? Number(raw) : DEFAULT_MIN_INTERVAL_MS;
}

function burst(): number {
  const raw = (process.env.RIS_BURST ?? '').trim();
  // createThrottle lifts anything below 1 to 1, so "0" means strict, not "off".
  return /^\d+$/.test(raw) ? Number(raw) : DEFAULT_BURST;
}

const upstreamThrottle = createThrottle({
  intervalMs: minIntervalMs,
  burst,
  maxQueue: MAX_QUEUE,
  maxWaitMs: MAX_WAIT_MS,
});

/**
 * The fetch for the current call: the host's override, otherwise the global one
 * behind the RIS throttle. A host that supplies its own fetch owns the rate
 * limit towards the RIS.
 */
export function risFetch(url: string, init: RequestInit): Promise<Response> {
  const override = storage.getStore();
  if (override !== undefined) {
    return override(url, init);
  }
  return upstreamThrottle.run(() => fetch(url, init), init.signal ?? undefined);
}
