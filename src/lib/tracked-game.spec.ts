import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import GamePage from '../routes/game/[id]/+page.svelte';
import { load as loadUnidentifiedGame } from '../routes/game/+page';
import { createInitialState, createSnookerStore } from './snooker-store';
import { formatEvent } from './state-utils';
import { playerNamesForGame, type GameEvent, type PersistedGame } from './types';

type NewEvent = GameEvent extends infer Event
  ? Event extends GameEvent
    ? Omit<Event, 'timestamp' | 'sequenceNumber'>
    : never
  : never;

function tiedFrame(): GameEvent[] {
  const events: GameEvent[] = [];
  const append = (event: NewEvent) =>
    events.push({ ...event, timestamp: events.length, sequenceNumber: events.length } as GameEvent);
  for (let index = 0; index < 21; index += 1)
    append({ type: 'FOUL', player: 0, points: 7, lostBall: false, retakeShot: true });
  for (let index = 0; index < 15; index += 1) {
    append({ type: 'POT', player: 0, color: 'red', points: 1 });
    append({ type: 'POT', player: 0, color: 'black', points: 7 });
  }
  for (const [color, points] of [
    ['yellow', 2],
    ['green', 3],
    ['brown', 4],
    ['blue', 5],
    ['pink', 6],
    ['black', 7],
  ] as const) {
    append({ type: 'POT', player: 0, color, points });
  }
  return events;
}

const trackedGame: PersistedGame = {
  gameId: 'first-frame',
  events: [],
  creatorId: 'creator-id',
  participants: [
    { userId: 'creator-id', username: 'Alice' },
    { userId: 'opponent-id', username: 'Bob' },
  ],
  revision: 0,
  opponentAcceptedAt: 1,
};

describe('named tracked game client behavior', () => {
  it('redirects the retired unidentified game route to authenticated setup', () => {
    try {
      loadUnidentifiedGame({} as never);
      throw new Error('Expected redirect');
    } catch (error) {
      expect(error).toMatchObject({ status: 307, location: '/' });
    }
  });

  it('uses snapshots for labels and event descriptions with legacy fallbacks', () => {
    expect(playerNamesForGame(trackedGame)).toEqual(['Alice', 'Bob']);
    expect(playerNamesForGame({})).toEqual(['Player 1', 'Player 2']);
    const miss = { type: 'MISS', player: 1, timestamp: 1, sequenceNumber: 0 } as const;
    expect(formatEvent(miss, ['Alice', 'Bob'])).toBe('Bob misses');
    expect(formatEvent(miss)).toBe('Player 2 misses');
  });

  it('flushes and acknowledges the latest revision before creating and navigating', async () => {
    const order: string[] = [];
    const saveState = vi.fn(async (game: PersistedGame) => {
      order.push(`save:${game.events.length}:${game.revision}`);
      return 1;
    });
    const createTrackedGame = vi.fn(async () => {
      order.push('create');
      return 'second-frame';
    });
    const navigate = vi.fn(async () => {
      order.push('navigate');
    });
    const store = createSnookerStore(trackedGame, undefined, {
      saveState,
      createTrackedGame,
      navigate,
      saveDelayMs: 60_000,
    });
    store.handleMiss();

    await store.resetGame();

    expect(order).toEqual(['save:1:0', 'create', 'navigate']);
    expect(store.getState().revision).toBe(1);
    expect(createTrackedGame).toHaveBeenCalledWith('opponent-id', expect.any(String));
    expect(navigate).toHaveBeenCalledWith('/game/second-frame');
    store.dispose();
  });

  it('reuses one creation key when a new-frame request is retried', async () => {
    const creationKeys: string[] = [];
    const createTrackedGame = vi.fn(async (_opponentId: string, idempotencyKey: string) => {
      creationKeys.push(idempotencyKey);
      if (creationKeys.length === 1) throw new Error('network unavailable');
      return 'second-frame';
    });
    const navigate = vi.fn(async () => undefined);
    const store = createSnookerStore(trackedGame, undefined, {
      createTrackedGame,
      navigate,
      saveDelayMs: 60_000,
    });

    await expect(store.resetGame()).rejects.toThrow('network unavailable');
    await store.resetGame();

    expect(creationKeys).toHaveLength(2);
    expect(creationKeys[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(creationKeys[1]).toBe(creationKeys[0]);
    expect(navigate).toHaveBeenCalledWith('/game/second-frame');
    store.dispose();
  });

  it('does not create or navigate when the completion flush fails', async () => {
    const createTrackedGame = vi.fn(async () => 'second-frame');
    const navigate = vi.fn(async () => undefined);
    const store = createSnookerStore(trackedGame, undefined, {
      saveState: vi.fn(async () => {
        throw new Error('conflict');
      }),
      createTrackedGame,
      navigate,
      saveDelayMs: 60_000,
    });
    store.handleMiss();

    await expect(store.resetGame()).rejects.toThrow('conflict');
    expect(createTrackedGame).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    store.dispose();
  });

  it('renders the respot choice after a toss and continues play after the choice', () => {
    const tied = tiedFrame();
    const toss = {
      type: 'RESPOT_TOSS_WINNER',
      player: 1,
      timestamp: tied.length,
      sequenceNumber: tied.length,
    } as const;
    const choice = {
      type: 'RESPOT_CHOICE',
      player: 1,
      goFirst: true,
      timestamp: tied.length + 1,
      sequenceNumber: tied.length + 1,
    } as const;
    const beforeToss = render(GamePage, {
      props: {
        data: {
          initialState: { ...trackedGame, events: tied },
          user: { id: 'creator-id', username: 'Alice' },
        },
      },
    }).body;
    const afterToss = render(GamePage, {
      props: {
        data: {
          initialState: { ...trackedGame, events: [...tied, toss] },
          user: { id: 'creator-id', username: 'Alice' },
        },
      },
    }).body;
    const afterChoice = render(GamePage, {
      props: {
        data: {
          initialState: { ...trackedGame, events: [...tied, toss, choice] },
          user: { id: 'creator-id', username: 'Alice' },
        },
      },
    }).body;

    expect(beforeToss).toContain('Toss coin for re-spot');
    expect(beforeToss).not.toContain('>Miss</button>');
    expect(afterToss).toContain('Bob to choose who goes first');
    expect(afterToss).toContain('Go First');
    expect(afterToss).not.toContain('>Miss</button>');
    expect(afterChoice).not.toContain('to choose who goes first');
    expect(afterChoice).toContain('black (7)');
    expect(afterChoice).toContain('>Miss</button>');
  });

  it('marks legacy compatibility data read-only and renders no mutation controls', () => {
    const rendered = render(GamePage, {
      props: {
        data: {
          initialState: {
            gameId: 'legacy-frame',
            events: [{ type: 'MISS', player: 0, timestamp: 1, sequenceNumber: 0 }],
          },
          user: { id: 'reader-id', username: 'Reader' },
        },
      },
    }).body;

    expect(rendered).toContain('legacy game is retained for read-only compatibility');
    expect(rendered).toContain('read-only');
    expect(rendered).not.toContain('Score Controls');
    expect(rendered).not.toContain('Undo last action');
    expect(rendered).not.toContain('Start New Game');
    expect(rendered).not.toContain('Toss coin for re-spot');
  });

  it('renders the newly loaded route ID and empty log rather than the prior route state', () => {
    const first = render(GamePage, {
      props: {
        data: {
          initialState: {
            ...trackedGame,
            events: [{ type: 'MISS', player: 0, timestamp: 1, sequenceNumber: 0 }],
          },
          user: { id: 'creator-id', username: 'Alice' },
        },
      },
    }).body;
    const second = render(GamePage, {
      props: {
        data: {
          initialState: { ...trackedGame, gameId: 'second-frame', events: [], revision: 0 },
          user: { id: 'creator-id', username: 'Alice' },
        },
      },
    }).body;

    expect(first).toContain('first-frame');
    expect(first).toContain('Alice misses');
    expect(second).toContain('second-frame');
    expect(second).not.toContain('first-frame');
    expect(second).not.toContain('Alice misses');
  });

  it('recreates empty rendered state for the new route instead of retaining a completed frame', () => {
    const completed = createInitialState();
    completed.isOver = true;
    completed.winner = 0;
    const oldStore = createSnookerStore(trackedGame, completed, { canPersist: false });

    // The keyed game page destroys this instance and constructs from the newly loaded game.
    oldStore.dispose();
    const nextStore = createSnookerStore(
      { ...trackedGame, gameId: 'second-frame', events: [], revision: 0 },
      undefined,
      { canPersist: false },
    );

    expect(oldStore.getState().currentState.isOver).toBe(true);
    expect(nextStore.getState()).toMatchObject({
      gameId: 'second-frame',
      events: [],
      currentState: { isOver: false, scores: [0, 0] },
    });
    nextStore.dispose();
  });
});
