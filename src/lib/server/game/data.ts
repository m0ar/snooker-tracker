import { calculateBreakStats, createInitialState, replayGameEvents } from '$lib/state-utils';
import type { GameEvent, GameState, PersistedGame } from '$lib/types';
import type { D1Database } from '@cloudflare/workers-types';

interface TrackedGameRow {
  game_id: string;
  creator_id: string;
  player_one_id: string;
  player_one_username: string;
  player_two_id: string;
  player_two_username: string;
  events_json: string;
  state_json: string;
  revision: number;
  status: string;
  player_one_score: number | null;
  player_two_score: number | null;
  winner_slot: number | null;
  winner_id: string | null;
  player_one_longest_pot_chain: number | null;
  player_two_longest_pot_chain: number | null;
  player_one_highest_break: number | null;
  player_two_highest_break: number | null;
  completed_at: number | null;
  opponent_accepted_at: number | null;
}

interface CompletedGameResult {
  scores: [number, number];
  winnerSlot: 0 | 1;
  longestPotChains: [number, number];
  highestBreaks: [number, number];
}

function deriveCompletedGameResult(
  events: GameEvent[],
  state: GameState,
): CompletedGameResult | null {
  if (!state.isOver) return null;
  if (state.winner !== 0 && state.winner !== 1) {
    throw new Error('Completed authoritative game has no winner');
  }
  const breaks = calculateBreakStats(events);
  return {
    scores: [state.scores[0], state.scores[1]],
    winnerSlot: state.winner,
    longestPotChains: breaks.longestPotChains,
    highestBreaks: breaks.highestBreaks,
  };
}

function primary(database: D1Database): D1Database {
  // D1 writes always target the primary. Explicit first-primary sessions ensure a GET or a
  // post-CAS classification does not observe a lagging replica after creation/update.
  const withSession = (
    database as unknown as {
      withSession?: (constraint: 'first-primary') => D1Database;
    }
  ).withSession;
  return withSession ? withSession.call(database, 'first-primary') : database;
}

function stateJson(state: GameState): string {
  return JSON.stringify(state);
}

function rowToGame(row: TrackedGameRow): PersistedGame {
  const events = JSON.parse(row.events_json) as unknown;
  if (!Array.isArray(events)) throw new Error('Invalid authoritative game events');
  const replayed = replayGameEvents(events as GameEvent[]);
  const expectedStatus = replayed.ok && replayed.state.isOver ? 'completed' : 'active';
  if (
    !replayed.ok ||
    stateJson(replayed.state) !== row.state_json ||
    row.status !== expectedStatus
  ) {
    throw new Error('Authoritative game state failed provenance validation');
  }

  const result = deriveCompletedGameResult(events as GameEvent[], replayed.state);
  const resultIsValid = result
    ? row.player_one_score === result.scores[0] &&
      row.player_two_score === result.scores[1] &&
      row.winner_slot === result.winnerSlot &&
      row.winner_id === (result.winnerSlot === 0 ? row.player_one_id : row.player_two_id) &&
      row.player_one_longest_pot_chain === result.longestPotChains[0] &&
      row.player_two_longest_pot_chain === result.longestPotChains[1] &&
      row.player_one_highest_break === result.highestBreaks[0] &&
      row.player_two_highest_break === result.highestBreaks[1] &&
      typeof row.completed_at === 'number' &&
      Number.isSafeInteger(row.completed_at) &&
      row.completed_at >= 0
    : row.player_one_score === null &&
      row.player_two_score === null &&
      row.winner_slot === null &&
      row.winner_id === null &&
      row.player_one_longest_pot_chain === null &&
      row.player_two_longest_pot_chain === null &&
      row.player_one_highest_break === null &&
      row.player_two_highest_break === null &&
      row.completed_at === null;
  if (!resultIsValid) throw new Error('Authoritative game result failed provenance validation');

  return {
    gameId: row.game_id,
    events: events as GameEvent[],
    creatorId: row.creator_id,
    participants: [
      { userId: row.player_one_id, username: row.player_one_username },
      { userId: row.player_two_id, username: row.player_two_username },
    ],
    revision: row.revision,
    opponentAcceptedAt: row.opponent_accepted_at,
  };
}

export async function getTrackedGame(
  database: D1Database,
  gameId: string,
): Promise<PersistedGame | null> {
  const row = await primary(database)
    .prepare(
      `SELECT game_id, creator_id, player_one_id, player_one_username,
              player_two_id, player_two_username, events_json, state_json, revision, status,
              player_one_score, player_two_score, winner_slot, winner_id,
              player_one_longest_pot_chain, player_two_longest_pot_chain,
              player_one_highest_break, player_two_highest_break, completed_at,
              opponent_accepted_at
       FROM tracked_games WHERE game_id = ?`,
    )
    .bind(gameId)
    .first<TrackedGameRow>();
  return row ? rowToGame(row) : null;
}

export async function trackedGameExists(database: D1Database, gameId: string): Promise<boolean> {
  return Boolean(
    await primary(database)
      .prepare('SELECT game_id FROM tracked_games WHERE game_id = ?')
      .bind(gameId)
      .first(),
  );
}

export interface TrackedGameCreationRecord {
  gameId: string;
  opponentId: string;
  status: 'active' | 'completed';
}

export async function getTrackedGameByCreationKey(
  database: D1Database,
  creatorId: string,
  creationKey: string,
): Promise<TrackedGameCreationRecord | null> {
  const row = await primary(database)
    .prepare(
      `SELECT game_id, player_two_id, status
       FROM tracked_games WHERE creator_id = ? AND creation_key = ?`,
    )
    .bind(creatorId, creationKey)
    .first<{ game_id: string; player_two_id: string; status: 'active' | 'completed' }>();
  return row ? { gameId: row.game_id, opponentId: row.player_two_id, status: row.status } : null;
}

export async function insertTrackedGame(
  database: D1Database,
  game: Required<Pick<PersistedGame, 'gameId' | 'creatorId' | 'participants'>> & {
    creationKey: string;
    creationIpHash: string;
    creationAccountHash: string;
  },
  now: number,
): Promise<void> {
  await database
    .prepare(
      `INSERT INTO tracked_games
         (game_id, creator_id, player_one_id, player_one_username,
          player_two_id, player_two_username, events_json, state_json,
          revision, status, created_at, updated_at, creation_key,
          creation_ip_hash, creation_account_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?, ?, ?, ?)`,
    )
    .bind(
      game.gameId,
      game.creatorId,
      game.participants[0].userId,
      game.participants[0].username,
      game.participants[1].userId,
      game.participants[1].username,
      '[]',
      stateJson(createInitialState()),
      now,
      now,
      game.creationKey,
      game.creationIpHash,
      game.creationAccountHash,
    )
    .run();
}

export async function getCreationRetryAfter(
  database: D1Database,
  ipKeyHash: string,
  accountKeyHash: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<number> {
  // A trigger reports the first failed guard, but both dimensions can already be exhausted. Honor
  // whichever currently exhausted fixed window ends later rather than depending on trigger order.
  const row = await primary(database)
    .prepare(
      `SELECT MAX(expires_at) AS expires_at
       FROM tracked_game_creation_limits
       WHERE expires_at > ? AND (
         (scope = 'ip' AND key_hash = ? AND attempts >= 30)
         OR (scope = 'account' AND key_hash = ? AND attempts >= 10)
       )`,
    )
    .bind(nowSeconds, ipKeyHash, accountKeyHash)
    .first<{ expires_at: number | null }>();
  return Math.max(1, (row?.expires_at ?? nowSeconds + 1) - nowSeconds);
}

export type TrackedUpdateResult =
  | { outcome: 'updated'; revision: number }
  | { outcome: 'not-found' | 'forbidden' | 'pending-acceptance' | 'conflict' };

export async function updateTrackedGame(
  database: D1Database,
  input: {
    gameId: string;
    creatorId: string;
    expectedRevision: number;
    events: GameEvent[];
    now: number;
  },
): Promise<TrackedUpdateResult> {
  // Replay again at the persistence boundary: neither state nor result values are accepted from
  // the request handler or browser, even if another caller is added later.
  const replayed = replayGameEvents(input.events);
  if (!replayed.ok) throw new Error('Invalid authoritative game events');
  const completed = deriveCompletedGameResult(input.events, replayed.state);
  const status = completed ? 'completed' : 'active';
  const winnerSlot = completed?.winnerSlot ?? null;
  const result = await database
    .prepare(
      `UPDATE tracked_games
       SET events_json = ?, state_json = ?, revision = revision + 1,
           status = ?, updated_at = ?,
           player_one_score = ?, player_two_score = ?, winner_slot = ?,
           winner_id = CASE ? WHEN 0 THEN player_one_id WHEN 1 THEN player_two_id END,
           player_one_longest_pot_chain = ?, player_two_longest_pot_chain = ?,
           player_one_highest_break = ?, player_two_highest_break = ?,
           completed_at = CASE
             WHEN ? = 'completed' THEN
               CASE WHEN status = 'completed' THEN completed_at ELSE ? END
             ELSE NULL
           END
       WHERE game_id = ? AND creator_id = ? AND revision = ?
         AND opponent_accepted_at IS NOT NULL`,
    )
    .bind(
      JSON.stringify(input.events),
      stateJson(replayed.state),
      status,
      input.now,
      completed?.scores[0] ?? null,
      completed?.scores[1] ?? null,
      winnerSlot,
      winnerSlot,
      completed?.longestPotChains[0] ?? null,
      completed?.longestPotChains[1] ?? null,
      completed?.highestBreaks[0] ?? null,
      completed?.highestBreaks[1] ?? null,
      status,
      input.now,
      input.gameId,
      input.creatorId,
      input.expectedRevision,
    )
    .run();

  if ((result.meta.changes ?? 0) === 1) {
    return { outcome: 'updated', revision: input.expectedRevision + 1 };
  }

  const current = await primary(database)
    .prepare(
      'SELECT creator_id, revision, opponent_accepted_at FROM tracked_games WHERE game_id = ?',
    )
    .bind(input.gameId)
    .first<{ creator_id: string; revision: number; opponent_accepted_at: number | null }>();
  if (!current) return { outcome: 'not-found' };
  if (current.creator_id !== input.creatorId) return { outcome: 'forbidden' };
  if (current.opponent_accepted_at === null) return { outcome: 'pending-acceptance' };
  return { outcome: 'conflict' };
}

export interface PendingGameInvitation {
  gameId: string;
  creator: { id: string; username: string };
  createdAt: number;
}

export async function listPendingGameInvitations(
  database: D1Database,
  opponentId: string,
  limit = 20,
): Promise<PendingGameInvitation[]> {
  const result = await primary(database)
    .prepare(
      `SELECT game_id, creator_id, player_one_username, player_two_username, created_at
       FROM tracked_games INDEXED BY tracked_games_pending_opponent_idx
       WHERE player_two_id = ? AND creator_id <> player_two_id
         AND opponent_accepted_at IS NULL
       ORDER BY created_at DESC, game_id DESC
       LIMIT ?`,
    )
    .bind(opponentId, limit)
    .all<{
      game_id: string;
      creator_id: string;
      player_one_username: string;
      player_two_username: string;
      created_at: number;
    }>();
  return (result.results ?? []).map((row) => ({
    gameId: row.game_id,
    creator: {
      id: row.creator_id,
      username: row.creator_id === opponentId ? row.player_two_username : row.player_one_username,
    },
    createdAt: row.created_at,
  }));
}

export type AcceptGameResult =
  | { outcome: 'accepted'; acceptedAt: number }
  | { outcome: 'not-found' | 'forbidden' };

export async function acceptGameInvitation(
  database: D1Database,
  gameId: string,
  opponentId: string,
  now: number,
): Promise<AcceptGameResult> {
  const result = await database
    .prepare(
      `UPDATE tracked_games SET opponent_accepted_at = ?
       WHERE game_id = ? AND player_two_id = ? AND creator_id <> ?
         AND opponent_accepted_at IS NULL`,
    )
    .bind(now, gameId, opponentId, opponentId)
    .run();
  if ((result.meta.changes ?? 0) === 1) return { outcome: 'accepted', acceptedAt: now };

  const current = await primary(database)
    .prepare(
      'SELECT creator_id, player_two_id, opponent_accepted_at FROM tracked_games WHERE game_id = ?',
    )
    .bind(gameId)
    .first<{ creator_id: string; player_two_id: string; opponent_accepted_at: number | null }>();
  if (!current) return { outcome: 'not-found' };
  if (current.player_two_id !== opponentId || current.creator_id === opponentId) {
    return { outcome: 'forbidden' };
  }
  if (typeof current.opponent_accepted_at === 'number') {
    return { outcome: 'accepted', acceptedAt: current.opponent_accepted_at };
  }
  throw new Error('Game invitation acceptance did not converge');
}
