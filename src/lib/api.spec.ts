import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  failedSaves,
  retrySave,
  retrySaves,
  RETRY_DELAY_MS,
  SAVE_TIMEOUT_MS,
  unsavedState,
  writeRemoteState,
} from './api';
import type { PersistedGame } from './types';

const state = (gameId: string, timestamp: number): PersistedGame => ({
  gameId,
  events: [{ type: 'MISS', player: 0, timestamp, sequenceNumber: 0 }],
});

// Each request stays open until answered
let requests: { body: PersistedGame; answer: (status: number) => Promise<void> }[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  requests = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    return new Promise<Response>((resolve, reject) => {
      // As the real fetch does
      init.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
      requests.push({
        body: JSON.parse(init.body as string),
        answer: async (status) => {
          resolve(new Response(null, { status }));
          await vi.advanceTimersByTimeAsync(0);
        },
      });
    });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('writeRemoteState', () => {
  it('sends one save at a time, and only the newest of those waiting', async () => {
    writeRemoteState(state('vs-order', 1));
    writeRemoteState(state('vs-order', 2));
    const done = writeRemoteState(state('vs-order', 3));

    expect(requests).toHaveLength(1);
    await requests[0].answer(200);
    expect(requests).toHaveLength(2);
    expect(requests[1].body).toEqual(state('vs-order', 3));
    await requests[1].answer(200);
    await done;
    expect(requests).toHaveLength(2);
    expect(unsavedState('vs-order')).toBeUndefined();
  });

  it('keeps a failed save until a retry succeeds', async () => {
    writeRemoteState(state('vs-failed', 1));
    await requests[0].answer(401);

    expect(get(failedSaves)['vs-failed']).toMatchObject({ status: 401, retrying: false });
    expect(unsavedState('vs-failed')).toEqual(state('vs-failed', 1));

    retrySave('vs-failed');
    expect(get(failedSaves)['vs-failed'].retrying).toBe(true);
    await requests[1].answer(200);
    expect(get(failedSaves)['vs-failed']).toBeUndefined();
  });

  it('retries all failed games at once', async () => {
    writeRemoteState(state('vs-first', 1));
    writeRemoteState(state('vs-second', 1));
    await requests[0].answer(401);
    await requests[1].answer(401);

    retrySaves();

    expect(requests.slice(2).map((request) => request.body.gameId)).toEqual([
      'vs-first',
      'vs-second',
    ]);
    await requests[2].answer(200);
    await requests[3].answer(200);
    expect(get(failedSaves)).toEqual({});
  });

  it('tries once more by itself after a server error', async () => {
    writeRemoteState(state('vs-busy', 1));
    await requests[0].answer(500);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await requests[1].answer(500);

    expect(get(failedSaves)['vs-busy']).toMatchObject({ status: 500 });
  });

  it('lets a newer state replace a pending retry', async () => {
    writeRemoteState(state('vs-replaced', 1));
    await requests[0].answer(500);
    writeRemoteState(state('vs-replaced', 2));
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

    expect(requests).toHaveLength(2);
    expect(requests[1].body).toEqual(state('vs-replaced', 2));
    await requests[1].answer(200);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(requests).toHaveLength(2);
    expect(get(failedSaves)['vs-replaced']).toBeUndefined();
  });

  it('gives up on a request that is never answered', async () => {
    writeRemoteState(state('vs-hanging', 1));

    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS + RETRY_DELAY_MS);
    expect(requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    expect(get(failedSaves)['vs-hanging']).toMatchObject({ status: 0, retrying: false });
  });

  it('reports a hanging save at once, and moves on to the newer state', async () => {
    writeRemoteState(state('vs-stuck', 1));
    writeRemoteState(state('vs-stuck', 2));

    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS + RETRY_DELAY_MS);

    expect(get(failedSaves)['vs-stuck']).toMatchObject({ state: state('vs-stuck', 2) });
    expect(requests[1].body).toEqual(state('vs-stuck', 2));
    await requests[1].answer(200);
    expect(get(failedSaves)['vs-stuck']).toBeUndefined();
  });

  it('sends each save of an anonymous game on its own, once', async () => {
    writeRemoteState(state('some-anonymous-game', 1));
    writeRemoteState(state('some-anonymous-game', 2));

    expect(requests).toHaveLength(2);
    await requests[0].answer(500);
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    expect(requests).toHaveLength(2);
    expect(get(failedSaves)['some-anonymous-game']).toBeUndefined();
  });
});
