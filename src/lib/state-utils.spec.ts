import { describe, expect, it, vi } from 'vitest';
import { addEndGameStatsToState, createInitialState } from './state-utils';
import { playRespot, playTie } from './test-frames';
import type { GameEvent } from './types';

vi.mock('./api', () => ({ writeRemoteState: vi.fn() }));

describe('break statistics', () => {
  it('credits a break to the potter, even when the other player wins the toss', () => {
    // Player 0 wins the toss, straight after player 1 potted the black
    vi.spyOn(Math, 'random').mockReturnValueOnce(0);
    const store = playRespot('test');
    const { currentState } = store.getState();

    expect(currentState.isOver).toBe(true);
    // Player 0 potted yellow and green in a row, player 1 never more than a black at once
    expect(currentState.highestBreaks).toEqual([5, 7]);
    expect(currentState.longestBreaks).toEqual([2, 1]);
  });

  it('can leave a tied frame with the toss undecided', () => {
    const { currentState } = playTie('test').getState();

    expect(currentState).toMatchObject({ isRespot: true, isOver: false, scores: [49, 49] });
  });

  const at = { player: 0, timestamp: 1, sequenceNumber: 0 } as const;
  const black: GameEvent = { ...at, type: 'POT', color: 'black', points: 7 };
  const foul = { ...at, type: 'FOUL', points: 4, lostBall: false } as const;

  it.each<[string, GameEvent]>([
    ['a miss', { ...at, type: 'MISS' }],
    ['a foul', { ...foul, retakeShot: false }],
    ['a foul with a retake', { ...foul, retakeShot: true }],
    ['a toss', { ...at, type: 'RESPOT_TOSS_WINNER' }],
    ['a toss choice', { ...at, type: 'RESPOT_CHOICE', goFirst: true }],
  ])('ends a break at %s, even if the same player pots next', (_, between) => {
    const events = [black, black, between, black];

    expect(addEndGameStatsToState({ currentState: createInitialState(), events })).toMatchObject({
      longestBreaks: [2, 0],
      highestBreaks: [14, 0],
    });
  });
});
