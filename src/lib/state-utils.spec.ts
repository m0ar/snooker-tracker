import { calculateBreakStats } from './state-utils';
import type { GameEvent } from './types';
import { describe, expect, it } from 'vitest';

type NewGameEvent = GameEvent extends infer Event
  ? Event extends GameEvent
    ? Omit<Event, 'timestamp' | 'sequenceNumber'>
    : never
  : never;

function events(...values: NewGameEvent[]): GameEvent[] {
  return values.map(
    (event, sequenceNumber) =>
      ({ ...event, sequenceNumber, timestamp: sequenceNumber }) as GameEvent,
  );
}

describe('calculateBreakStats', () => {
  it('attributes each break to its potter across misses and player changes', () => {
    const result = calculateBreakStats(
      events(
        { type: 'POT', player: 0, color: 'red', points: 1 },
        { type: 'POT', player: 0, color: 'black', points: 7 },
        { type: 'MISS', player: 0 },
        { type: 'POT', player: 1, color: 'red', points: 1 },
        { type: 'FOUL', player: 1, points: 4, lostBall: false, retakeShot: true },
        { type: 'POT', player: 1, color: 'red', points: 1 },
        { type: 'POT', player: 1, color: 'pink', points: 6 },
        { type: 'MISS', player: 1 },
      ),
    );

    expect(result).toEqual({ longestPotChains: [2, 2], highestBreaks: [8, 7] });
  });

  it('ends a break on retake fouls and does not count foul points', () => {
    const result = calculateBreakStats(
      events(
        { type: 'POT', player: 0, color: 'red', points: 1 },
        { type: 'POT', player: 0, color: 'blue', points: 5 },
        { type: 'FOUL', player: 0, points: 7, lostBall: false, retakeShot: true },
        { type: 'POT', player: 0, color: 'red', points: 1 },
        { type: 'POT', player: 0, color: 'black', points: 7 },
        { type: 'FOUL', player: 0, points: 4, lostBall: false, retakeShot: false },
      ),
    );

    expect(result).toEqual({ longestPotChains: [2, 0], highestBreaks: [8, 0] });
  });

  it('tallies a final pot and keeps respot administration and a final foul out of breaks', () => {
    const finalPot = events(
      { type: 'POT', player: 0, color: 'pink', points: 6 },
      { type: 'POT', player: 0, color: 'black', points: 7 },
    );
    expect(calculateBreakStats(finalPot)).toEqual({
      longestPotChains: [2, 0],
      highestBreaks: [13, 0],
    });

    const respotFoul = events(
      { type: 'POT', player: 0, color: 'black', points: 7 },
      { type: 'RESPOT_TOSS_WINNER', player: 1 },
      { type: 'RESPOT_CHOICE', player: 1, goFirst: false },
      { type: 'FOUL', player: 0, points: 7, lostBall: false, retakeShot: false },
    );
    expect(calculateBreakStats(respotFoul)).toEqual({
      longestPotChains: [1, 0],
      highestBreaks: [7, 0],
    });
  });
});
