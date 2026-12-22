import { isRedirect } from '@sveltejs/kit';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGameStore } from '$lib/server/game-store';
import { createMatch, recordResult, type Opponent } from '$lib/server/matches';
import { getHeadToHead, getOpponents } from '$lib/server/stats';
import { createTestDatabase } from '$lib/server/test-db';
import { signUp } from '$lib/server/users';
import { opponentHref, winRate, type HeadToHead, type OpponentRecord } from '$lib/stats';
import type { GameState, User } from '$lib/types';
import { load as loadHeadToHead } from './[type]/+page.server';
import { load as loadForGame } from './game/[id]/+page.server';
import { load as loadOverview } from './+page.server';

let db: D1Database;
let dispose: () => Promise<void>;
let ronnie: User;
let judd: User;
let mark: User;

beforeAll(async () => {
  ({ db, dispose } = await createTestDatabase());
  const create = async (username: string) => {
    const result = await signUp(db, username, 'maximum-break');
    if (!result.ok) throw new Error(result.error);
    return result.user;
  };
  [ronnie, judd, mark] = [await create('Ronnie'), await create('Judd'), await create('Mark')];
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await db.prepare('DELETE FROM matches').run();
});
afterAll(() => dispose());

const user = (username: string): Opponent => ({ type: 'user', username });
const guest = (name: string): Opponent => ({ type: 'guest', name });

interface Result {
  scores: [number, number];
  highest: [number, number];
  longest: [number, number];
}

const state = ({ scores, highest, longest }: Result) =>
  ({
    isOver: true,
    winner: scores[0] > scores[1] ? 0 : 1,
    scores,
    highestBreaks: highest,
    longestBreaks: longest,
  }) as GameState;

const simple = (first: number, second: number): Result => ({
  scores: [first, second],
  highest: [0, 0],
  longest: [0, 0],
});

let clock = 0;
/** Starts a match, finished if a result is given. Each happens later than the one before. */
async function play(me: User, opponent: Opponent, iBreak: boolean, result?: Result) {
  clock += 86_400_000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
  const created = await createMatch(db, getGameStore(undefined)!, me, opponent, iBreak);
  if (!created.ok) throw new Error(created.error);
  if (result) await recordResult(db, created.gameId, state(result));
  vi.mocked(Date.now).mockRestore();
  return created.gameId;
}

const overview = async (viewer: User | null) => {
  const event = { locals: { db, user: viewer } };
  const data = await loadOverview(event as unknown as Parameters<typeof loadOverview>[0]);
  return (data as { opponents: OpponentRecord[] }).opponents;
};

/** Follows the link as the server would see it */
const headToHead = async (viewer: User | null, href: string) => {
  const url = new URL(href, 'http://localhost');
  const type = url.pathname.split('/')[2];
  const event = { locals: { db, user: viewer }, params: { type }, url };
  const data = await loadHeadToHead(event as unknown as Parameters<typeof loadHeadToHead>[0]);
  return (data as { stats: HeadToHead }).stats;
};

const forGame = async (viewer: User | null, id: string) => {
  const event = { locals: { db, user: viewer }, params: { id } };
  return loadForGame(event as unknown as Parameters<typeof loadForGame>[0]);
};

describe('statistics', () => {
  // Ronnie's scores first in the comments
  async function playSeries() {
    // Ronnie breaks: 70-40, breaks 30 and 16, chains 9 and 4
    await play(ronnie, user('judd'), true, {
      scores: [70, 40],
      highest: [30, 16],
      longest: [9, 4],
    });
    // Judd breaks, started by Ronnie: 25-80
    await play(ronnie, user('judd'), false, {
      scores: [80, 25],
      highest: [52, 8],
      longest: [12, 3],
    });
    // Judd starts it and breaks: 61-55
    await play(judd, user('ronnie'), true, {
      scores: [55, 61],
      highest: [20, 41],
      longest: [5, 11],
    });
  }

  it('adds up every figure from either seat', async () => {
    await playSeries();

    expect(await headToHead(ronnie, '/stats/user?name=JUDD')).toMatchObject({
      opponent: { type: 'user', name: 'Judd' },
      played: 3,
      you: { won: 2, points: 70 + 25 + 61, highestBreak: 41, longestChain: 11 },
      them: { won: 1, points: 40 + 80 + 55, highestBreak: 52, longestChain: 12 },
      recent: [
        { won: true, score: 61, opponentScore: 55 },
        { won: false, score: 25, opponentScore: 80 },
        { won: true, score: 70, opponentScore: 40 },
      ],
    });
    expect(await headToHead(judd, '/stats/user?name=ronnie')).toMatchObject({
      you: { won: 1, points: 175, highestBreak: 52, longestChain: 12 },
      them: { won: 2, points: 156, highestBreak: 41, longestChain: 11 },
    });
    expect(await overview(ronnie)).toEqual([{ type: 'user', name: 'Judd', played: 3, won: 2 }]);
    expect(await overview(judd)).toEqual([{ type: 'user', name: 'Ronnie', played: 3, won: 1 }]);
    expect(winRate(2, 3)).toBe('67%');
    expect(winRate(0, 0)).toBe('–');
  });

  it('leaves out unfinished and undone frames', async () => {
    await play(ronnie, user('judd'), true);
    const undone = await play(ronnie, user('judd'), true, simple(100, 0));
    await recordResult(db, undone, { isOver: false } as GameState);
    await play(ronnie, guest('Dave'), true);

    expect(await overview(ronnie)).toEqual([]);
    await expect(headToHead(ronnie, '/stats/user?name=judd')).rejects.toMatchObject({
      status: 404,
    });

    await play(ronnie, user('judd'), true, simple(1, 2));
    expect(await headToHead(ronnie, '/stats/user?name=judd')).toMatchObject({
      played: 1,
      you: { won: 0, points: 1 },
    });
  });

  it('lists the most recently played opponent first', async () => {
    await play(ronnie, user('judd'), true, simple(2, 1));
    await play(ronnie, guest('Dave'), true, simple(2, 1));
    await play(ronnie, user('mark'), true, simple(2, 1));
    await play(ronnie, user('judd'), false, simple(2, 1));

    expect((await overview(ronnie)).map((opponent) => opponent.name)).toEqual([
      'Judd',
      'Mark',
      'Dave',
    ]);
  });

  it('keeps the guests of each user apart', async () => {
    await play(ronnie, guest('Dave'), true, simple(50, 10));
    await play(judd, guest('dave'), true, simple(3, 90));

    expect(await overview(ronnie)).toEqual([{ type: 'guest', name: 'Dave', played: 1, won: 1 }]);
    expect(await overview(judd)).toEqual([{ type: 'guest', name: 'dave', played: 1, won: 0 }]);
    expect(await headToHead(ronnie, '/stats/guest?name=dave')).toMatchObject({
      played: 1,
      you: { points: 50 },
    });
    await expect(headToHead(mark, '/stats/guest?name=dave')).rejects.toMatchObject({
      status: 404,
    });
  });

  it('groups a guest regardless of case, with the latest spelling', async () => {
    await play(ronnie, guest('dave'), true, simple(2, 1));
    await play(ronnie, guest('  DaVe '), false, simple(2, 1));

    expect(await overview(ronnie)).toEqual([{ type: 'guest', name: 'DaVe', played: 2, won: 1 }]);
    expect((await headToHead(ronnie, '/stats/guest?name=DAVE')).opponent.name).toBe('DaVe');
  });

  it('keeps a guest and a user with the same name apart', async () => {
    await play(ronnie, user('judd'), true, simple(10, 1));
    await play(ronnie, guest('Judd'), true, simple(1, 20));

    const [guestRecord, userRecord] = await overview(ronnie);
    expect(opponentHref(guestRecord)).not.toBe(opponentHref(userRecord));
    expect(await headToHead(ronnie, opponentHref(guestRecord))).toMatchObject({
      opponent: { type: 'guest' },
      played: 1,
      you: { points: 1 },
    });
    expect(await headToHead(ronnie, opponentHref(userRecord))).toMatchObject({
      opponent: { type: 'user' },
      played: 1,
      you: { points: 10 },
    });
  });

  it.each(['a/b', 'who?', '100%', '%2F', 'a&name=b', '#1', '..', '.', 'a+b c', 'Åsa 王'])(
    'links to the guest %j',
    async (name) => {
      await play(ronnie, guest(name), true, simple(2, 1));

      const [record] = await overview(ronnie);
      expect(record.name).toBe(name);
      expect((await headToHead(ronnie, opponentHref(record))).opponent.name).toBe(name);
    },
  );

  it.each([
    '/stats/user?name=mark',
    '/stats/user?name=nobody',
    '/stats/user?name=ronnie',
    '/stats/user',
    '/stats/guest?name=judd',
    '/stats/other?name=judd',
  ])('has nothing at %s', async (href) => {
    await play(ronnie, user('judd'), true, simple(2, 1));

    await expect(headToHead(ronnie, href)).rejects.toMatchObject({
      status: 404,
      body: { message: 'No finished frames against that opponent' },
    });
  });

  it('shows the 20 latest frames, but counts them all', async () => {
    for (let frame = 1; frame <= 22; frame++) {
      await play(ronnie, user('judd'), true, simple(frame, 0));
    }

    const stats = await headToHead(ronnie, '/stats/user?name=judd');

    expect(stats.played).toBe(22);
    expect(stats.you.points).toBe((22 * 23) / 2);
    expect(stats.recent).toHaveLength(20);
    expect(stats.recent.map((frame) => frame.score)).toEqual(
      Array.from({ length: 20 }, (_, i) => 22 - i),
    );
  });

  it('is only for signed in users', async () => {
    for (const request of [
      overview(null),
      headToHead(null, '/stats/user?name=judd'),
      forGame(null, 'vs-any'),
    ]) {
      await expect(request).rejects.toSatisfy(isRedirect);
    }
  });

  describe('from the game over screen', () => {
    it('leads to the head to head of a recorded frame', async () => {
      const gameId = await play(ronnie, guest('a/b'), false, simple(2, 1));

      await expect(forGame(ronnie, gameId)).rejects.toMatchObject({
        location: '/stats/guest?name=a%2Fb',
      });
    });

    it('explains that a frame is not recorded yet', async () => {
      const first = await play(judd, user('ronnie'), true);
      expect(await forGame(ronnie, first)).toEqual({ opponent: 'Judd', earlier: null });

      await play(ronnie, user('judd'), true, simple(2, 1));
      expect(await forGame(ronnie, first)).toEqual({
        opponent: 'Judd',
        earlier: '/stats/user?name=Judd',
      });
    });

    it('is only for the players', async () => {
      const gameId = await play(ronnie, user('judd'), true, simple(2, 1));

      await expect(forGame(mark, gameId)).rejects.toMatchObject({ status: 404 });
      await expect(forGame(ronnie, 'vs-missing')).rejects.toMatchObject({ status: 404 });
    });
  });

  it('reads through the indexes', async () => {
    await playSeries();
    const queries: { sql: string; values: unknown[] }[] = [];
    // Records what is run, and runs it
    const recording = {
      prepare: (sql: string) => ({
        bind: (...values: unknown[]) => {
          queries.push({ sql, values });
          return db.prepare(sql).bind(...values);
        },
      }),
    } as unknown as D1Database;

    await getOpponents(recording, ronnie.id);
    await getHeadToHead(recording, ronnie.id, 'user', 'judd');

    expect(queries).toHaveLength(3);
    for (const { sql, values } of queries) {
      const { results } = await db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...values)
        .all<{ detail: string }>();
      // Each branch of the union searches an index on one of the players
      const reads = results.map((row) => row.detail).filter((step) => / matches\b/.test(step));
      expect(reads).toHaveLength(2);
      for (const read of reads) {
        expect(read).toMatch(/^SEARCH matches USING INDEX matches_player[01]_finished /);
      }
    }
  });
});
