import { isRedirect, type Redirect } from '@sveltejs/kit';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGameStore } from '$lib/server/game-store';
import { createTestDatabase } from '$lib/server/test-db';
import { signUp } from '$lib/server/users';
import type { User } from '$lib/types';
import { actions, load } from './+page.server';

let db: D1Database;
let dispose: () => Promise<void>;
let ronnie: User;
let judd: User;

beforeAll(async () => {
  ({ db, dispose } = await createTestDatabase());
  const create = async (username: string) => {
    const result = await signUp(db, username, 'maximum-break');
    if (!result.ok) throw new Error(result.error);
    return result.user;
  };
  [ronnie, judd] = [await create('Ronnie'), await create('Judd')];
});
beforeEach(async () => {
  await db.prepare('DELETE FROM matches').run();
});
afterAll(() => dispose());

const store = getGameStore(undefined)!;

const submit = (fields: Record<string, string>, user: User | null = ronnie) => {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  const request = new Request('http://localhost/match/new', { method: 'POST', body });
  const event = { request, locals: { db, user } };
  return actions.default(event as unknown as Parameters<typeof actions.default>[0]);
};

/** Submits and returns the id of the created game */
const create = async (fields: Record<string, string>) => {
  const redirect = await Promise.resolve(submit(fields)).then(
    () => expect.fail('expected a redirect'),
    (thrown: Redirect) => thrown,
  );
  expect(redirect.location).toMatch(/^\/game\/vs-/);
  return redirect.location.slice('/game/'.length);
};

const matches = async () => (await db.prepare('SELECT * FROM matches').all()).results;

const againstJudd = { type: 'user', username: ' jUDD ', breaker: 'me' };
const againstGuest = { type: 'guest', guestName: '  Uncle Bob ', breaker: 'opponent' };

describe('new match', () => {
  it('is created against an existing user, with an empty game', async () => {
    const gameId = await create(againstJudd);

    expect(await matches()).toEqual([
      expect.objectContaining({
        game_id: gameId,
        created_by: ronnie.id,
        player0_user_id: ronnie.id,
        player0_guest_name: null,
        player1_user_id: judd.id,
        player1_guest_key: null,
        completed_at: null,
      }),
    ]);
    expect(JSON.parse((await store.get(gameId))!)).toEqual({ gameId, events: [] });
  });

  it('gets an id which cannot be guessed', async () => {
    const ids = [await create(againstJudd), await create(againstJudd)];

    // At least 64 bits, safe in a URL, after the readable part
    const suffixes = ids.map((id) => id.match(/^vs-[a-z]+-[a-z]+-[a-z]+-([\w-]{11})$/)?.[1]);
    expect(suffixes[0]).toBeDefined();
    expect(suffixes[1]).toBeDefined();
    expect(suffixes[0]).not.toBe(suffixes[1]);
  });

  it('stores a guest who breaks off as player 0', async () => {
    await create(againstGuest);

    expect(await matches()).toEqual([
      expect.objectContaining({
        player0_user_id: null,
        player0_guest_name: 'Uncle Bob',
        player0_guest_key: 'uncle bob',
        player1_user_id: ronnie.id,
      }),
    ]);
  });

  it.each([
    [{ type: 'user', username: 'nobody', breaker: 'me' }, 'There is no user with that username'],
    [{ type: 'user', username: 'RONNIE', breaker: 'me' }, "You can't play against yourself"],
    [{ type: 'guest', guestName: '   ', breaker: 'me' }, 'Guest name must be 1-30 characters'],
    [
      { type: 'guest', guestName: 'x'.repeat(31), breaker: 'me' },
      'Guest name must be 1-30 characters',
    ],
    [{ guestName: 'Bob', breaker: 'me' }, 'Choose who you are playing'],
    [{ type: 'guest', guestName: 'Bob' }, 'Choose who breaks off'],
  ])('rejects %j', async (fields: Record<string, string>, error) => {
    expect(await submit(fields)).toMatchObject({ status: 400, data: { ...fields, error } });
    expect(await matches()).toEqual([]);
  });

  it('leaves nothing behind if the game cannot be stored', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('KV is down'));

    expect(await submit(againstJudd)).toMatchObject({ status: 503 });
    expect(await matches()).toEqual([]);
  });

  it('is only for signed in users', async () => {
    await expect(submit(againstJudd, null)).rejects.toMatchObject({ location: '/login' });
    const event = { locals: { db, user: null }, url: new URL('http://localhost/match/new') };
    await expect(load(event as unknown as Parameters<typeof load>[0])).rejects.toSatisfy(
      isRedirect,
    );
    expect(await matches()).toEqual([]);
  });

  it('prefills the opponent of a previous match, for its players only', async () => {
    const gameId = await create(againstGuest);
    const previous = async (user: User) => {
      const url = new URL(`http://localhost/match/new?from=${gameId}`);
      const event = { locals: { db, user }, url };
      return load(event as unknown as Parameters<typeof load>[0]);
    };

    expect(await previous(ronnie)).toEqual({
      previous: { type: 'guest', username: '', guestName: 'Uncle Bob' },
    });
    expect(await previous(judd)).toEqual({ previous: null });
  });
});
