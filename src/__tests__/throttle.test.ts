/**
 * Tests for the RIS request throttle and the User-Agent header.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { searchBundesrecht } from '../client.js';
import { formatErrorResponse, risErrorKind } from '../helpers.js';
import { ThrottleQueueFullError, createThrottle } from '../throttle.js';
import { PROJECT_URL, getUserAgent } from '../user-agent.js';

describe('createThrottle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const make = (intervalMs = 2000, maxQueue = 6, burst = 1) =>
    createThrottle({ intervalMs: () => intervalMs, burst: () => burst, maxQueue });

  it('spaces request starts by the interval', async () => {
    const throttle = make();
    const starts: number[] = [];
    const task = async (): Promise<void> => {
      starts.push(Date.now());
    };
    const t0 = Date.now();
    const all = Promise.all([throttle.run(task), throttle.run(task), throttle.run(task)]);
    await vi.advanceTimersByTimeAsync(10_000);
    await all;
    expect(starts.map((s) => s - t0)).toEqual([0, 2000, 4000]);
  });

  it('lets a burst start back to back, then refills one token per interval', async () => {
    const throttle = make(2000, 10, 3);
    const starts: number[] = [];
    const task = async (): Promise<void> => {
      starts.push(Date.now());
    };
    const t0 = Date.now();
    const all = Promise.all(Array.from({ length: 5 }, () => throttle.run(task)));
    await vi.advanceTimersByTimeAsync(10_000);
    await all;
    expect(starts.map((s) => s - t0)).toEqual([0, 0, 0, 2000, 4000]);
  });

  it('refills the burst while idle, but never beyond its size', async () => {
    const throttle = make(2000, 10, 2);
    const starts: number[] = [];
    const task = async (): Promise<void> => {
      starts.push(Date.now());
    };
    await Promise.all([throttle.run(task), throttle.run(task)]);
    await vi.advanceTimersByTimeAsync(60_000);
    const t1 = Date.now();
    starts.length = 0;
    const all = Promise.all(Array.from({ length: 3 }, () => throttle.run(task)));
    await vi.advanceTimersByTimeAsync(10_000);
    await all;
    expect(starts.map((s) => s - t1)).toEqual([0, 0, 2000]);
  });

  it('never runs two requests at the same time', async () => {
    const throttle = make(100, 6, 3);
    let running = 0;
    let peak = 0;
    const task = async (): Promise<void> => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      running--;
    };
    const all = Promise.all([throttle.run(task), throttle.run(task), throttle.run(task)]);
    await vi.advanceTimersByTimeAsync(30_000);
    await all;
    expect(peak).toBe(1);
  });

  it('lets a cancelled waiter leave without delaying the others or overlapping', async () => {
    const throttle = make(1000);
    let running = 0;
    let peak = 0;
    const starts: number[] = [];
    const task = async (): Promise<void> => {
      running++;
      peak = Math.max(peak, running);
      starts.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 300));
      running--;
    };
    const t0 = Date.now();
    const controller = new AbortController();
    const first = throttle.run(task);
    const cancelled = throttle.run(task, controller.signal);
    const third = throttle.run(task);
    const cancelledResult = expect(cancelled).rejects.toBeDefined();
    controller.abort(new Error('cancelled'));
    await cancelledResult;
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([first, third]);
    expect(starts.map((s) => s - t0)).toEqual([0, 1000]);
    expect(peak).toBe(1);
  });

  it('rejects at once when the queue is full', async () => {
    const throttle = make(1000, 2);
    const task = async (): Promise<void> => undefined;
    const queued = [throttle.run(task), throttle.run(task)];
    await expect(throttle.run(task)).rejects.toBeInstanceOf(ThrottleQueueFullError);
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(queued);
  });

  it('rejects a request that waits longer than maxWaitMs, without blocking the next', async () => {
    const throttle = createThrottle({
      intervalMs: () => 1000,
      burst: () => 1,
      maxQueue: 6,
      maxWaitMs: 5000,
    });
    const slow = async (): Promise<string> => {
      await new Promise((resolve) => setTimeout(resolve, 8000));
      return 'slow';
    };
    const first = throttle.run(slow);
    const second = throttle.run(async () => 'second');
    const secondResult = expect(second).rejects.toMatchObject({
      name: 'ThrottleQueueFullError',
      message: expect.stringContaining('waited 5 s'),
    });
    await vi.advanceTimersByTimeAsync(5000);
    await secondResult;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(first).resolves.toBe('slow');
    const third = throttle.run(async () => 'third');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(third).resolves.toBe('third');
  });

  it('passes through when the interval is 0', async () => {
    const throttle = make(0);
    const task = vi.fn(async () => 'ok');
    await expect(Promise.all([throttle.run(task), throttle.run(task)])).resolves.toEqual([
      'ok',
      'ok',
    ]);
    expect(task).toHaveBeenCalledTimes(2);
  });
});

describe('getUserAgent', () => {
  it('names project and URL without a contact', () => {
    expect(getUserAgent({})).toMatch(
      new RegExp(`^ris-mcp-ts-fork/\\d+\\.\\d+\\.\\d+\\S* \\(\\+${PROJECT_URL}\\)$`),
    );
  });

  it('adds the operator contact', () => {
    expect(getUserAgent({ RIS_CONTACT: 'admin@example.org' })).toContain(
      '(contact: admin@example.org; +',
    );
  });

  it('names the system the requests come from', () => {
    expect(getUserAgent({ RIS_APP_NAME: 'NiKi', RIS_CONTACT: 'admin@example.org' })).toContain(
      '(app: NiKi; contact: admin@example.org; +',
    );
    expect(getUserAgent({ RIS_APP_NAME: 'NiKi' })).toContain('(app: NiKi; +');
  });

  it('keeps separators out of the app name', () => {
    expect(getUserAgent({ RIS_APP_NAME: 'a); evil (b' })).toContain('(app: a evil b; +');
  });

  it('strips characters a header cannot carry', () => {
    const ua = getUserAgent({ RIS_CONTACT: 'a@b.at\r\nX-Evil: 1 ü' });
    expect(ua).not.toMatch(/[\r\n]/);
    expect(ua).not.toContain('ü');
  });
});

describe('client requests', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('send the User-Agent with the RIS contact', async () => {
    vi.stubEnv('RIS_CONTACT', 'admin@example.org');
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          OgdSearchResult: {
            OgdDocumentResults: {
              Hits: { '@pageNumber': '1', '@pageSize': '10', '#text': '0' },
            },
          },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', mockFetch);
    await searchBundesrecht({ Suchworte: 'test' });
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['User-Agent']).toContain(
      'contact: admin@example.org',
    );
  });
});

describe('full queue as seen by the user', () => {
  it('explains in German that this server spaces its RIS requests, without blaming the RIS', () => {
    const error = new ThrottleQueueFullError(6);
    const text = formatErrorResponse(error);
    expect(text).toContain('Open-Government-Data-Schnittstelle');
    expect(text).toContain('nicht an der Frage');
    expect(text).toContain('Dieser Server');
    expect(text).not.toContain('Der Betreiber erlaubt');
    expect(text).toContain('10 bis 20 Sekunden');
    expect(risErrorKind(error)).toBe('upstream');
  });
});
