import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getGameStore } from '$lib/server/game-store';
import { createMatch } from '$lib/server/matches';
import { createTestDatabase } from '$lib/server/test-db';
import { signUp } from '$lib/server/users';
import { playMaximum, playRespot } from '$lib/test-frames';
import type { GameEvent, User } from '$lib/types';
import { GET, POST } from './+server';

vi.mock('$lib/api', () => ({ writeRemoteState: vi.fn() }));

let db: D1Database;
let dispose: () => Promise<void>;
let ronnie: User;
let judd: User;
let outsider: User;

beforeAll(async () => {
  ({ db, dispose } = await createTestDatabase());
  const create = async (username: string) => {
    const result = await signUp(db, username, 'maximum-break');
    if (!result.ok) throw new Error(result.error);
    return result.user;
  };
  [ronnie, judd, outsider] = [await create('Ronnie'), await create('Judd'), await create('Mark')];
});
afterAll(() => dispose());

const store = getGameStore(undefined)!;

/** Ronnie breaks against Judd */
async function newMatch() {
  const opponent = { type: 'user', username: 'judd' } as const;
  const result = await createMatch(db, store, ronnie, opponent, true);
  if (!result.ok) throw new Error(result.error);
  return result.gameId;
}

interface Options {
  user?: User | null;
  database?: D1Database;
  bodyId?: string;
  contentType?: string;
}

const post = (gameId: string, events: unknown, options: Options = {}) => {
  const { user = ronnie, bodyId = gameId, contentType = 'application/json' } = options;
  const database = 'database' in options ? options.database : db;
  const request = new Request('http://localhost', {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: JSON.stringify({ gameId: bodyId, events }),
  });
  const event = { params: { id: gameId }, request, locals: { db: database, user } };
  return POST(event as unknown as Parameters<typeof POST>[0]) as Promise<Response>;
};

const read = async (
  gameId: string,
  database: D1Database | undefined = db,
  user: User | null = null,
) => {
  const event = { params: { id: gameId }, locals: { db: database, user } };
  const response = (await GET(event as unknown as Parameters<typeof GET>[0])) as Response;
  return response.json();
};

const row = (gameId: string) =>
  db.prepare('SELECT * FROM matches WHERE game_id = ?').bind(gameId).first();

const noResult = {
  completed_at: null,
  winner: null,
  player0_score: null,
  player1_score: null,
  player0_longest_break: null,
  player1_longest_break: null,
  player0_highest_break: null,
  player1_highest_break: null,
};

const eventsOf = (play: typeof playMaximum) => play('test').getState().events;

describe('saving a game between players', () => {
  it('records the result of a finished game', async () => {
    const gameId = await newMatch();

    await post(gameId, eventsOf(playMaximum));

    expect(await row(gameId)).toMatchObject({
      completed_at: expect.any(Number),
      winner: 0,
      player0_score: 147,
      player1_score: 0,
      player0_longest_break: 36,
      player1_longest_break: 0,
      player0_highest_break: 147,
      player1_highest_break: 0,
    });
  });

  it('accepts a re-spotted black', async () => {
    const gameId = await newMatch();
    vi.spyOn(Math, 'random').mockReturnValueOnce(0);

    await post(gameId, eventsOf(playRespot), { user: judd });

    expect(await row(gameId)).toMatchObject({
      winner: 1,
      player0_score: 49,
      player1_score: 56,
      player0_highest_break: 5,
      player1_highest_break: 7,
    });
  });

  it('leaves the result empty until the game is over, and clears it on undo', async () => {
    const gameId = await newMatch();
    const events = eventsOf(playMaximum);

    await post(gameId, events.slice(0, -1));
    expect(await row(gameId)).toMatchObject(noResult);
    await post(gameId, events);
    await post(gameId, events.slice(0, -1));
    expect(await row(gameId)).toMatchObject(noResult);
    expect((await read(gameId)).events).toHaveLength(35);
  });

  it('keeps the completion time when saved again', async () => {
    const gameId = await newMatch();
    const events = eventsOf(playMaximum);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);

    await post(gameId, events);
    now.mockReturnValue(2_000);
    await post(gameId, events);
    now.mockRestore();

    expect(await row(gameId)).toMatchObject({ completed_at: 1_000, player0_score: 147 });
  });

  it.each([
    ['somebody signed out', 401, () => null],
    ['an outsider', 403, () => outsider],
  ])('refuses %s', async (_, status, user) => {
    const gameId = await newMatch();

    await expect(post(gameId, eventsOf(playMaximum), { user: user() })).rejects.toMatchObject({
      status,
    });
    expect(await row(gameId)).toMatchObject(noResult);
    expect((await read(gameId)).events).toEqual([]);
  });

  it('refuses a game without a match', async () => {
    await expect(post('vs-made-up-game', [])).rejects.toMatchObject({ status: 404 });
    await expect(read('vs-made-up-game')).rejects.toMatchObject({ status: 404 });
  });

  it('refuses tampered events', async () => {
    const gameId = await newMatch();
    const events = eventsOf(playMaximum).map((event) => ({ ...event, points: 7 }) as GameEvent);

    await expect(post(gameId, events)).rejects.toMatchObject({ status: 400 });
    expect(await row(gameId)).toMatchObject(noResult);
  });

  it('only accepts JSON', async () => {
    const gameId = await newMatch();

    await expect(post(gameId, [], { contentType: '' })).rejects.toMatchObject({ status: 415 });
  });

  it('fails without a database, rather than saving as if anonymous', async () => {
    const gameId = await newMatch();
    const events = eventsOf(playMaximum);
    const broken = {
      prepare: () => {
        throw new Error('D1 is down');
      },
    } as unknown as D1Database;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    for (const database of [undefined, broken]) {
      await expect(post(gameId, events, { database })).rejects.toMatchObject({ status: 503 });
    }
    expect((await read(gameId)).events).toEqual([]);
    vi.restoreAllMocks();
  });
});

describe('reading a game between players', () => {
  it('adds the names, and nothing else, for its players', async () => {
    const gameId = await newMatch();

    for (const user of [ronnie, judd]) {
      expect(await read(gameId, db, user)).toEqual({
        gameId,
        events: [],
        players: ['Ronnie', 'Judd'],
      });
    }
  });

  it('gives others the game without names', async () => {
    const gameId = await newMatch();
    // Not even names which have ended up in the stored game
    await store.put(gameId, JSON.stringify({ gameId, events: [], players: ['a', 'b'] }));

    for (const user of [null, outsider]) {
      expect(await read(gameId, db, user)).toEqual({ gameId, events: [] });
    }
  });

  it('stores only the known fields of each event', async () => {
    const gameId = await newMatch();
    const miss = { type: 'MISS', player: 0, timestamp: 1, sequenceNumber: 0 };

    await post(gameId, [{ ...miss, note: 'extra', players: ['a', 'b'] }]);

    expect(JSON.parse((await store.get(gameId))!)).toEqual({ gameId, events: [miss] });
  });
});

describe('anonymous games', () => {
  it('does not let a body write to another game', async () => {
    const gameId = await newMatch();

    for (const id of ['some-anonymous-game', 'vs-another-game']) {
      await expect(post(id, [], { bodyId: gameId })).rejects.toMatchObject({ status: 400 });
    }
    await expect(post(gameId, [], { bodyId: 'other' })).rejects.toMatchObject({ status: 400 });
  });

  it('are saved as sent, without touching the database', async () => {
    const prepare = vi.fn();
    const database = { prepare } as unknown as D1Database;
    const events = [{ anything: 'goes' }];

    await post('some-anonymous-game', events, { database, user: null });

    expect(await read('some-anonymous-game', database)).toEqual({
      gameId: 'some-anonymous-game',
      events,
    });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('work without a database', async () => {
    await post('another-anonymous-game', [], { database: undefined, user: null });

    expect((await read('another-anonymous-game', undefined)).events).toEqual([]);
  });

  it('come without names, even ones stored with them', async () => {
    const gameId = 'named-anonymous-game';
    await store.put(gameId, JSON.stringify({ gameId, events: [], players: ['a', 'b'] }));

    expect(await read(gameId, db, ronnie)).toEqual({ gameId, events: [] });
  });
});
