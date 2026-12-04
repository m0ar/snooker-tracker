import { describe, expect, it } from 'vitest';
import type { PersistedGame } from '$lib/types';
import { GAME_EVENTS_MAX, sameTrackedIdentity, validatePersistedGame } from './validation';

const tracked: PersistedGame = {
  gameId: 'server-id',
  events: [],
  creatorId: 'user-1',
  participants: [
    { userId: 'user-1', username: 'Alice' },
    { userId: 'user-2', username: 'Bob' },
  ],
};

describe('persisted game validation', () => {
  it('accepts backward-compatible legacy documents and complete tracked identities', () => {
    expect(validatePersistedGame({ gameId: 'old-friendly-id', events: [] })).toBe(true);
    expect(validatePersistedGame(tracked)).toBe(true);
  });

  it('rejects partial identities, arbitrary fields, malformed events, and oversized logs', () => {
    expect(validatePersistedGame({ gameId: 'x', events: [], creatorId: 'user-1' })).toBe(false);
    expect(validatePersistedGame({ gameId: 'x', events: [], admin: true })).toBe(false);
    expect(
      validatePersistedGame({
        gameId: 'x',
        events: [{ type: 'MISS', player: 0, timestamp: 1, sequenceNumber: 9 }],
      }),
    ).toBe(false);
    expect(
      validatePersistedGame({
        gameId: 'x',
        events: Array.from({ length: GAME_EVENTS_MAX + 1 }),
      }),
    ).toBe(false);
  });

  it('compares every immutable identity field', () => {
    expect(sameTrackedIdentity(tracked, structuredClone(tracked))).toBe(true);
    const renamed = structuredClone(tracked);
    renamed.participants![1].username = 'Mallory';
    expect(sameTrackedIdentity(tracked, renamed)).toBe(false);
  });
});
