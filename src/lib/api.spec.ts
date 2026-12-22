import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failedSaves, retrySave, RETRY_DELAY_MS, unsavedState, writeRemoteState } from './api';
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
    return new Promise<Response>((resolve) => {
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

  it('tries once more by itself after a server error', async () => {
    writeRemoteState(state('vs-busy', 1));
    await requests[0].answer(500);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await requests[1].answer(500);

    expect(get(failedSaves)['vs-busy']).toMatchObject({ status: 500 });
  });

  it('does not report failures of anonymous games', async () => {
    writeRemoteState(state('some-anonymous-game', 1));
    await requests[0].answer(400);

    expect(get(failedSaves)['some-anonymous-game']).toBeUndefined();
  });
});
