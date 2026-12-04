import { describe, expect, it, vi } from 'vitest';
import { createSnookerStore } from './snooker-store';
import { formatEvent } from './state-utils';
import { playerNamesForGame, type PersistedGame } from './types';

const trackedGame: PersistedGame = {
  gameId: 'first-frame',
  events: [],
  creatorId: 'creator-id',
  participants: [
    { userId: 'creator-id', username: 'Alice' },
    { userId: 'opponent-id', username: 'Bob' },
  ],
};

describe('named tracked game client behavior', () => {
  it('uses snapshots for labels and event descriptions with legacy fallbacks', () => {
    expect(playerNamesForGame(trackedGame)).toEqual(['Alice', 'Bob']);
    expect(playerNamesForGame({})).toEqual(['Player 1', 'Player 2']);
    const miss = { type: 'MISS', player: 1, timestamp: 1, sequenceNumber: 0 } as const;
    expect(formatEvent(miss, ['Alice', 'Bob'])).toBe('Bob misses');
    expect(formatEvent(miss)).toBe('Player 2 misses');
  });

  it('creates the next tracked frame through the server path with the same opponent', async () => {
    const createTrackedGame = vi.fn(async () => 'second-frame');
    const navigate = vi.fn(async () => undefined);
    const store = createSnookerStore(trackedGame, undefined, {
      createTrackedGame,
      navigate,
    });

    await store.resetGame();

    expect(createTrackedGame).toHaveBeenCalledWith('opponent-id');
    expect(navigate).toHaveBeenCalledWith('/game/second-frame');
  });
});
