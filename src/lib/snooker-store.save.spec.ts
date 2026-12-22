import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeRemoteState } from './api';
import { createSnookerStore } from './snooker-store';
import { playMaximum } from './test-frames';

vi.mock('./api', () => ({ writeRemoteState: vi.fn() }));
const save = vi.mocked(writeRemoteState);

beforeEach(() => {
  vi.useFakeTimers();
  save.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('saving', () => {
  it('saves at once when the game is over, and when that is undone', () => {
    const store = playMaximum('vs-test');

    // No time has passed, so only reaching the end has saved anything
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0][0].events).toHaveLength(36);

    store.undoLastEvent();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].events).toHaveLength(35);
  });

  it('delays other saves', () => {
    const store = createSnookerStore({ gameId: 'vs-test', events: [] });
    store.handleMiss();

    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(save).toHaveBeenCalledOnce();
  });

  it('does not save a game with players before it changes', () => {
    createSnookerStore({ gameId: 'vs-test', events: [] });
    vi.advanceTimersByTime(5_000);

    expect(save).not.toHaveBeenCalled();
  });

  it('sends a delayed save at once when flushed, and only once', () => {
    const store = createSnookerStore({ gameId: 'vs-test', events: [] });
    store.flush();
    store.handleMiss();

    store.flush();
    store.flush();
    vi.advanceTimersByTime(5_000);

    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0][0].events).toHaveLength(1);
  });

  it('still saves a new anonymous game', () => {
    createSnookerStore();
    vi.advanceTimersByTime(1_000);

    expect(save).toHaveBeenCalledOnce();
  });
});
