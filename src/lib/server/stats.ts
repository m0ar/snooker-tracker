import type { Frame, HeadToHead, OpponentRecord, OpponentType } from '$lib/stats';
import { guestKey } from './matches';

export const RECENT_FRAMES = 20;

// The finished frames of user ?1, turned so that "my" columns are theirs whichever seat they had.
// Guests stay private: a match with a guest can only have been created by its one user.
const side = (me: 0 | 1, them: 0 | 1) => `
  SELECT game_id, created_at, completed_at, winner = ${me} AS won,
    player${them}_user_id AS opponent_id,
    player${them}_guest_key AS guest_key,
    player${them}_guest_name AS guest_name,
    player${me}_score AS my_score,
    player${them}_score AS their_score,
    player${me}_highest_break AS my_highest,
    player${them}_highest_break AS their_highest,
    player${me}_longest_break AS my_longest,
    player${them}_longest_break AS their_longest
  FROM matches
  WHERE player${me}_user_id = ?1 AND completed_at IS NOT NULL`;

const FRAMES = `frames AS (${side(0, 1)} UNION ALL ${side(1, 0)})`;

/** Everybody the user has finished a frame against, most recently played first */
export async function getOpponents(db: D1Database, userId: string): Promise<OpponentRecord[]> {
  const { results } = await db
    .prepare(
      `WITH ${FRAMES},
       named AS (
         SELECT *, first_value(guest_name) OVER (
           PARTITION BY opponent_id, guest_key ORDER BY created_at DESC, game_id
         ) AS latest_guest_name
         FROM frames
       )
       SELECT CASE WHEN opponent_id IS NULL THEN 'guest' ELSE 'user' END AS type,
         coalesce(users.username, latest_guest_name) AS name,
         count(*) AS played,
         sum(won) AS won
       FROM named
       LEFT JOIN users ON users.id = opponent_id
       GROUP BY opponent_id, guest_key
       ORDER BY max(completed_at) DESC`,
    )
    .bind(userId)
    .all<OpponentRecord>();
  return results;
}

interface TotalsRow {
  name: string;
  played: number;
  won: number;
  my_points: number;
  their_points: number;
  my_highest: number;
  their_highest: number;
  my_longest: number;
  their_longest: number;
}

/** Null if the user has no finished frame against them */
export async function getHeadToHead(
  db: D1Database,
  userId: string,
  type: OpponentType,
  name: string,
): Promise<HeadToHead | null> {
  const [filter, key] =
    type === 'user'
      ? ['opponent_id = (SELECT id FROM users WHERE username_key = ?2)', name.toLowerCase()]
      : ['guest_key = ?2', guestKey(name)];
  const chosen = `WITH ${FRAMES}, chosen AS (SELECT * FROM frames WHERE ${filter})`;

  const totals = await db
    .prepare(
      `${chosen}
       SELECT count(*) AS played,
         sum(won) AS won,
         sum(my_score) AS my_points,
         sum(their_score) AS their_points,
         max(my_highest) AS my_highest,
         max(their_highest) AS their_highest,
         max(my_longest) AS my_longest,
         max(their_longest) AS their_longest,
         (SELECT coalesce(users.username, guest_name)
          FROM chosen LEFT JOIN users ON users.id = opponent_id
          ORDER BY chosen.created_at DESC, game_id LIMIT 1) AS name
       FROM chosen`,
    )
    .bind(userId, key)
    .first<TotalsRow>();
  if (!totals || totals.played === 0) return null;

  const { results } = await db
    .prepare(
      `${chosen}
       SELECT game_id, completed_at, won, my_score, their_score
       FROM chosen
       ORDER BY completed_at DESC
       LIMIT ${RECENT_FRAMES}`,
    )
    .bind(userId, key)
    .all<{
      game_id: string;
      completed_at: number;
      won: number;
      my_score: number;
      their_score: number;
    }>();

  return {
    opponent: { type, name: totals.name },
    played: totals.played,
    you: {
      won: totals.won,
      points: totals.my_points,
      highestBreak: totals.my_highest,
      longestChain: totals.my_longest,
    },
    them: {
      won: totals.played - totals.won,
      points: totals.their_points,
      highestBreak: totals.their_highest,
      longestChain: totals.their_longest,
    },
    recent: results.map(
      (row): Frame => ({
        gameId: row.game_id,
        completedAt: row.completed_at,
        won: row.won === 1,
        score: row.my_score,
        opponentScore: row.their_score,
      }),
    ),
  };
}
