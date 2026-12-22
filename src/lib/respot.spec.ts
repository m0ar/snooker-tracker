import { describe, expect, it, vi } from 'vitest';
import { createSnookerStore, type SnookerStore } from './snooker-store';
import { playTie } from './test-frames';
import type { GameEvent, GameState, Player } from './types';
import { replayEvents } from './server/game-events';

vi.mock('./api', () => ({ writeRemoteState: vi.fn() }));
vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'debug').mockImplementation(() => {});

const stateOf = (store: SnookerStore): GameState => store.getState().currentState;
const eventsOf = (store: SnookerStore) => store.getState().events;
/** As when the page is loaded again */
const reload = (store: SnookerStore) =>
  stateOf(createSnookerStore({ gameId: 'vs-test', events: eventsOf(store) }));

const toss = (store: SnookerStore, winner: Player) => {
  vi.spyOn(Math, 'random').mockReturnValueOnce(winner === 0 ? 0.25 : 0.75);
  store.tossForRespot();
};

const shoot = [
  ['pot', (store: SnookerStore) => store.handlePot('black', 7)],
  ['miss', (store: SnookerStore) => store.handleMiss()],
  ['foul', (store: SnookerStore) => store.handleFoul(7, false, false)],
] as const;

const expectRefused = (store: SnookerStore, action: () => void) => {
  const before = eventsOf(store).length;
  action();
  expect(eventsOf(store)).toHaveLength(before);
};

describe('re-spotted black', () => {
  it('starts with only the toss', () => {
    const store = playTie('vs-test');

    expect(stateOf(store)).toMatchObject({ respotStage: 'toss', isOver: false });
    for (const [, shot] of shoot) expectRefused(store, () => shot(store));
    expectRefused(store, () => store.chooseRespotTurn(true));
    expect(reload(store)).toEqual(stateOf(store));
  });

  it('then waits for the winner of the toss to choose', () => {
    const store = playTie('vs-test');
    toss(store, 0);

    expect(stateOf(store)).toMatchObject({ respotStage: 'choice', respotChoice: 0 });
    for (const [, shot] of shoot) expectRefused(store, () => shot(store));
    expectRefused(store, () => store.tossForRespot());
    expect(reload(store)).toEqual(stateOf(store));
  });

  it.each<[Player, boolean, Player]>([
    [0, true, 0],
    [0, false, 1],
    [1, true, 1],
    [1, false, 0],
  ])(
    'when player %i wins the toss and goes first: %s, player %i plays and can win',
    (winner, goFirst, atTable) => {
      const store = playTie('vs-test');
      toss(store, winner);
      store.chooseRespotTurn(goFirst);

      expect(stateOf(store)).toMatchObject({
        currentPlayer: atTable,
        currentBreak: 0,
        colorsRemaining: 1,
        onRed: false,
      });
      expect(stateOf(store).respotStage).toBeUndefined();
      expectRefused(store, () => store.tossForRespot());
      expectRefused(store, () => store.chooseRespotTurn(true));
      expectRefused(store, () => store.handlePot('pink', 6));
      expect(reload(store)).toEqual(stateOf(store));

      store.handlePot('black', 7);

      expect(stateOf(store)).toMatchObject({ isOver: true, winner: atTable });
      expect(stateOf(store).scores[atTable]).toBe(56);
      expect(replayEvents(eventsOf(store))).toMatchObject({ ok: true, state: { winner: atTable } });
    },
  );

  it('starts again with a new toss after a second tie', () => {
    const store = playTie('vs-test');
    toss(store, 0);
    store.chooseRespotTurn(true);
    // A foul doesn't end the frame, 49-56, and then the fouler levels with the black
    store.handleFoul(7, false, false);
    expect(stateOf(store)).toMatchObject({ scores: [49, 56], isOver: false });
    expect(stateOf(store).respotStage).toBeUndefined();
    store.handleMiss();
    store.handlePot('black', 7);

    expect(stateOf(store)).toMatchObject({
      scores: [56, 56],
      respotStage: 'toss',
      isOver: false,
    });
    expect(stateOf(store).respotChoice).toBeUndefined();
    expect(reload(store)).toEqual(stateOf(store));
    toss(store, 1);
    store.chooseRespotTurn(true);
    store.handlePot('black', 7);
    expect(stateOf(store)).toMatchObject({ scores: [56, 63], winner: 1 });
    expect(replayEvents(eventsOf(store)).ok).toBe(true);
  });

  it('can be undone through every stage', () => {
    const store = playTie('vs-test');
    // Copies, as the reducer changes the scores in place
    const snapshot = () => structuredClone(stateOf(store));
    const stages = [snapshot()];
    toss(store, 0);
    stages.push(snapshot());
    store.chooseRespotTurn(false);
    stages.push(snapshot());
    store.handlePot('black', 7);

    for (const expected of stages.reverse()) {
      store.undoLastEvent();
      expect(stateOf(store)).toEqual(expected);
    }
    // And back past the tie
    store.undoLastEvent();
    expect(stateOf(store)).toMatchObject({ isRespot: false, scores: [49, 42] });
    expect(stateOf(store).respotStage).toBeUndefined();
  });
});

describe('old games, with shots played after a tie without a toss', () => {
  const tie = playTie('old').getState().events;
  const event = (fields: object) =>
    ({ timestamp: 1, sequenceNumber: 0, player: 1, ...fields }) as GameEvent;
  const black = (player: Player) => event({ type: 'POT', color: 'black', points: 7, player });
  const miss = event({ type: 'MISS' });
  const toss = event({ type: 'RESPOT_TOSS_WINNER', player: 0 });
  const load = (...events: GameEvent[]) =>
    createSnookerStore({ gameId: 'some-old-game', events: [...tie, ...events] });

  it.each<[string, GameEvent[], [number, number], Player]>([
    ['straight away', [black(1)], [49, 56], 1],
    ['after a miss', [miss, black(0)], [56, 49], 0],
    ['after a toss without a choice', [toss, miss, black(0)], [56, 49], 0],
    ['after a miss and then a toss', [miss, toss, black(0)], [56, 49], 0],
  ])('keeps the result of one won %s', (_, events, scores, winner) => {
    expect(stateOf(load(...events))).toMatchObject({ isOver: true, scores, winner });
  });

  it('can carry on one saved after a shot', () => {
    const store = load(miss);

    expect(stateOf(store).respotStage).toBeUndefined();
    store.handlePot('black', 7);
    expect(stateOf(store)).toMatchObject({ isOver: true, winner: 0 });
  });

  it.each([
    ['right after the tie', []],
    ['after a toss without a choice', [toss]],
    ['after a miss and then a toss', [miss, toss]],
  ])('can carry on one saved %s', (_, events) => {
    const store = load(...events);

    if (stateOf(store).respotStage === 'toss') store.tossForRespot();
    expect(stateOf(store).respotStage).toBe('choice');
    store.chooseRespotTurn(true);
    store.handlePot('black', 7);
    expect(stateOf(store).isOver).toBe(true);
  });
});
