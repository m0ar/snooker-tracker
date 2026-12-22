import { createLongNameId } from 'mnemonic-id';
import { PLAYER_GAME_PREFIX } from '$lib/game-id';
import type { GameState, PersistedGame, User } from '$lib/types';
import type { GameStore } from './game-store';
import { findUserByUsername } from './users';

const GUEST_NAME_MAX_LENGTH = 30;

export type Opponent = { type: 'user'; username: string } | { type: 'guest'; name: string };

type MatchPlayer = { userId: string; name: string } | { userId: null; name: string };

export interface Match {
  gameId: string;
  players: [MatchPlayer, MatchPlayer];
  completedAt: number | null;
}

type NewMatch = { ok: true; gameId: string } | { ok: false; error: string };

const failure = (error: string): NewMatch => ({ ok: false, error });

const cleanGuestName = (name: string) => name.trim().normalize();

/** Guests are told apart by this, whatever the spelling */
export const guestKey = (name: string) => cleanGuestName(name).toLowerCase();

async function resolveOpponent(
  db: D1Database,
  me: User,
  opponent: Opponent,
): Promise<MatchPlayer | string> {
  if (opponent.type === 'guest') {
    const name = cleanGuestName(opponent.name);
    const length = [...name].length;
    if (length < 1 || length > GUEST_NAME_MAX_LENGTH || /\p{Cc}/u.test(name)) {
      return `Guest name must be 1-${GUEST_NAME_MAX_LENGTH} characters`;
    }
    return { userId: null, name };
  }

  const user = await findUserByUsername(db, opponent.username.trim());
  if (!user) return 'There is no user with that username';
  if (user.id === me.id) return "You can't play against yourself";
  return { userId: user.id, name: user.username };
}

const playerColumns = ({ userId, name }: MatchPlayer) =>
  userId === null ? [null, name, guestKey(name)] : [userId, null, null];

/** Inserts the match and seeds the empty game */
export async function createMatch(
  db: D1Database,
  store: GameStore,
  me: User,
  opponent: Opponent,
  iBreak: boolean,
): Promise<NewMatch> {
  const other = await resolveOpponent(db, me, opponent);
  if (typeof other === 'string') return failure(other);

  const self = { userId: me.id, name: me.username };
  const [first, second] = iBreak ? [self, other] : [other, self];

  const insert = (gameId: string) =>
    db
      .prepare(
        `INSERT INTO matches (game_id, created_by,
           player0_user_id, player0_guest_name, player0_guest_key,
           player1_user_id, player1_guest_name, player1_guest_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (game_id) DO NOTHING`,
      )
      .bind(gameId, me.id, ...playerColumns(first), ...playerColumns(second), Date.now())
      .run();

  // The readable ids can collide, so try again with another one if so
  let gameId: string | undefined;
  for (let attempt = 0; attempt < 5 && !gameId; attempt++) {
    const candidate = `${PLAYER_GAME_PREFIX}${createLongNameId()}`;
    if ((await insert(candidate)).meta.changes > 0) gameId = candidate;
  }
  if (!gameId) throw new Error('Failed to find a free game id');

  const game: PersistedGame = { gameId, events: [] };
  try {
    await store.put(gameId, JSON.stringify(game));
  } catch (err) {
    await db.prepare('DELETE FROM matches WHERE game_id = ?').bind(gameId).run();
    throw err;
  }

  return { ok: true, gameId };
}

export async function getMatch(db: D1Database, gameId: string): Promise<Match | null> {
  const row = await db
    .prepare(
      `SELECT player0_user_id AS id0, coalesce(u0.username, player0_guest_name) AS name0,
              player1_user_id AS id1, coalesce(u1.username, player1_guest_name) AS name1,
              completed_at
       FROM matches
       LEFT JOIN users u0 ON u0.id = player0_user_id
       LEFT JOIN users u1 ON u1.id = player1_user_id
       WHERE game_id = ?`,
    )
    .bind(gameId)
    .first<{
      id0: string | null;
      name0: string;
      id1: string | null;
      name1: string;
      completed_at: number | null;
    }>();

  if (!row) return null;
  return {
    gameId,
    completedAt: row.completed_at,
    players: [
      { userId: row.id0, name: row.name0 },
      { userId: row.id1, name: row.name1 },
    ],
  };
}

/** Records the result of a finished game, or clears it if the game is not over */
export async function recordResult(db: D1Database, gameId: string, state: GameState) {
  const { isOver, winner, scores, longestBreaks, highestBreaks } = state;
  const result = isOver
    ? [winner!, ...scores, ...longestBreaks!, ...highestBreaks!]
    : Array<null>(7).fill(null);

  await db
    .prepare(
      // completed_at keeps its value when a finished game is saved again
      `UPDATE matches SET
         completed_at = CASE WHEN ?1 THEN coalesce(completed_at, ?2) END,
         winner = ?3, player0_score = ?4, player1_score = ?5,
         player0_longest_break = ?6, player1_longest_break = ?7,
         player0_highest_break = ?8, player1_highest_break = ?9
       WHERE game_id = ?10`,
    )
    .bind(isOver ? 1 : 0, Date.now(), ...result, gameId)
    .run();
}
