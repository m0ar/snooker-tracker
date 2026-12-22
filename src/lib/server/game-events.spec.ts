import { describe, expect, it, vi } from 'vitest';
import { playMaximum, playRespot, playTie } from '$lib/test-frames';
import { MAX_EVENTS, replayEvents } from './game-events';

vi.mock('$lib/api', () => ({ writeRemoteState: vi.fn() }));
// Replaying an illegal pot warns
vi.spyOn(console, 'warn').mockImplementation(() => {});

const at = { timestamp: 1, sequenceNumber: 0 };
const miss = { ...at, type: 'MISS', player: 0 };
const red = { ...at, type: 'POT', player: 0, color: 'red', points: 1 };
const foul = { ...at, type: 'FOUL', player: 0, points: 4, lostBall: false, retakeShot: false };

describe('replayEvents', () => {
  it.each([
    ['the maximum break', playMaximum],
    ['a tie', playTie],
    ['a re-spotted black', playRespot],
  ])('accepts %s and agrees with the store', (_, play) => {
    const { events, currentState } = play('test').getState();

    expect(replayEvents(events)).toEqual({ ok: true, events, state: currentState });
  });

  it('accepts what can happen after a toss without a choice', () => {
    const store = playTie('test');
    store.tossForRespot();
    store.handleFoul(7, false, true);
    store.handleMiss();
    store.handlePot('black', 7);

    expect(replayEvents(store.getState().events).ok).toBe(true);
  });

  it('drops fields it does not know', () => {
    const replay = replayEvents([{ ...red, scores: [100, 0] }]);

    expect(replay).toMatchObject({ ok: true, events: [red], state: { scores: [1, 0] } });
  });

  it.each([
    ['an unknown type', [{ ...at, type: 'CHEAT', player: 0 }]],
    ['something else than an event', [null]],
    ['an unknown player', [{ ...miss, player: 2 }]],
    ['a missing timestamp', [{ ...miss, timestamp: undefined }]],
    ['wrong pot points', [{ ...red, points: 7 }]],
    // With a colour on, where the list would otherwise get past the other checks
    ['a colour in a list', [red, { ...red, color: ['black'], points: 7 }]],
    ['points as text', [{ ...red, points: '1' }]],
    ['a player as text', [{ ...miss, player: '0' }]],
    ['a type in a list', [{ ...miss, type: ['MISS'] }]],
    ['foul points in a list', [{ ...foul, points: [4] }]],
    ['a timestamp as text', [{ ...miss, timestamp: '1' }]],
    ['an unknown colour', [{ ...red, color: 'toString' }]],
    ['a ball that is not on', [{ ...red, color: 'black', points: 7 }]],
    ['wrong foul points', [{ ...foul, points: 8 }]],
    ['a lost ball that is not a boolean', [{ ...foul, lostBall: 'yes' }]],
    ['a retake that is not a boolean', [{ ...foul, retakeShot: 1 }]],
    ['a pot out of turn', [{ ...red, player: 1 }]],
    ['a miss out of turn', [{ ...miss, player: 1 }]],
    ['a foul out of turn', [{ ...foul, player: 1 }]],
    ['a toss without a re-spot', [{ ...at, type: 'RESPOT_TOSS_WINNER', player: 0 }]],
    ['a choice without a re-spot', [{ ...at, type: 'RESPOT_CHOICE', player: 0, goFirst: true }]],
    ['too many events', Array(MAX_EVENTS + 1).fill(miss)],
    ['no list', 'events'],
  ])('rejects %s', (_, events) => {
    expect(replayEvents(events).ok).toBe(false);
  });

  it('rejects anything after the game is over', () => {
    const { events } = playMaximum('test').getState();

    expect(replayEvents([...events, miss]).ok).toBe(false);
  });
});
