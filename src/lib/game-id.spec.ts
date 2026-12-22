import { describe, expect, it } from 'vitest';
import { playerNames } from './game-id';

describe('playerNames', () => {
  const players: [string, string] = ['Ronnie', 'Judd'];

  it('are those of a game between players', () => {
    expect(playerNames({ gameId: 'vs-game', events: [], players })).toEqual(players);
    expect(playerNames({ gameId: 'vs-game', events: [] })).toBeUndefined();
  });

  it('are ignored for an anonymous game', () => {
    expect(playerNames({ gameId: 'some-game', events: [], players })).toBeUndefined();
    expect(playerNames(undefined)).toBeUndefined();
  });
});
