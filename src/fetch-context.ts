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
 * Optional throttle towards the RIS, off by default. The operator's OGD FAQ
 * sets its limits (0.5 requests per second, no parallel connections, off-hours
 * only) for mass downloads and asks for an announcement only beyond use
 * "comparable to manual use". Interactive lookups on behalf of people are that
 * kind of use (measured in one deployment: at most 30 tool calls a day), and a
 * strictly serial queue would let a single slow RIS answer hold up every user.
 * A deployment that does fetch in bulk sets `RIS_MIN_INTERVAL_MS` to the
 * average gap between two requests (2000 for the FAQ's rate); requests then
 * also never overlap. `RIS_BURST` (a number of at least 1, smaller or invalid
 * values mean 1) lets that many requests go out back to back first.
 */
const DEFAULT_MIN_INTERVAL_MS = 0;
/** Requests that may start back to back before the interval applies. */
const DEFAULT_BURST = 3;
/** Requests that may wait for their turn. */
const MAX_QUEUE = 6;
/**
 * Longest wait for a turn. The caller's own 30 s request timeout starts only when the
 * turn begins (`onStart`), so a throttled call ends after at most the two together.
 */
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
 * behind the RIS throttle (a pass-through unless `RIS_MIN_INTERVAL_MS` is set).
 * A host that supplies its own fetch owns the rate limit towards the RIS.
 *
 * `onStart` runs when the request actually goes out, which with the throttle on
 * is after its wait in the queue: callers start their request timeout there, so
 * time spent waiting for a turn is not taken from the RIS's time to answer.
 *
 * With the throttle on, the turn covers the whole exchange: the body is read
 * before the next request may start. `fetch` settles when the headers arrive,
 * and handing the turn on then would let the next request open a connection
 * while this body is still downloading, which is the parallel connection the
 * throttle exists to prevent.
 */
export function risFetch(url: string, init: RequestInit, onStart?: () => void): Promise<Response> {
  const override = storage.getStore();
  if (override !== undefined) {
    onStart?.();
    return override(url, init);
  }
  if (minIntervalMs() <= 0) {
    onStart?.();
    return fetch(url, init);
  }
  return upstreamThrottle.run(async () => {
    onStart?.();
    return buffered(await fetch(url, init));
  }, init.signal ?? undefined);
}

/** The same response with its body already downloaded. */
async function buffered(response: Response): Promise<Response> {
  const body = await response.arrayBuffer();
  // A null body keeps statuses that must not carry one (204, 304) constructible.
  return new Response(body.byteLength === 0 ? null : body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
