import { describe, expect, it } from 'vitest';
import { formatWinRate } from './statistics';

describe('statistics presentation', () => {
  it('defines zero-game win rate as zero percent', () => {
    expect(formatWinRate({ gamesPlayed: 0, wins: 0 })).toBe('0%');
  });

  it('rounds the integer wins/games ratio to at most one decimal place', () => {
    expect(formatWinRate({ gamesPlayed: 3, wins: 2 })).toBe('66.7%');
    expect(formatWinRate({ gamesPlayed: 4, wins: 3 })).toBe('75%');
    expect(formatWinRate({ gamesPlayed: 6, wins: 1 })).toBe('16.7%');
  });

  it('fails closed for malformed metrics instead of displaying a misleading rate', () => {
    expect(formatWinRate({ gamesPlayed: 2, wins: 3 })).toBe('—');
    expect(formatWinRate({ gamesPlayed: Number.MAX_SAFE_INTEGER + 1, wins: 1 })).toBe('—');
  });
});
