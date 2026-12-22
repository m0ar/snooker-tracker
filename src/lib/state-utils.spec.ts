import { describe, expect, it, vi } from 'vitest';
import { playRespot, playTie } from './test-frames';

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
});
