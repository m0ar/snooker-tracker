import { createInitialState, replayGameEvents } from '$lib/state-utils';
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
  return {
    gameId: row.game_id,
    events: events as GameEvent[],
    creatorId: row.creator_id,
    participants: [
      { userId: row.player_one_id, username: row.player_one_username },
      { userId: row.player_two_id, username: row.player_two_username },
    ],
    revision: row.revision,
  };
}

export async function getTrackedGame(
  database: D1Database,
  gameId: string,
): Promise<PersistedGame | null> {
  const row = await primary(database)
    .prepare(
      `SELECT game_id, creator_id, player_one_id, player_one_username,
              player_two_id, player_two_username, events_json, state_json, revision, status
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

export async function insertTrackedGame(
  database: D1Database,
  game: Required<Pick<PersistedGame, 'gameId' | 'creatorId' | 'participants'>>,
  now: number,
): Promise<void> {
  await database
    .prepare(
      `INSERT INTO tracked_games
         (game_id, creator_id, player_one_id, player_one_username,
          player_two_id, player_two_username, events_json, state_json,
          revision, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)`,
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
    )
    .run();
}

export type TrackedUpdateResult =
  | { outcome: 'updated'; revision: number }
  | { outcome: 'not-found' | 'forbidden' | 'conflict' };

export async function updateTrackedGame(
  database: D1Database,
  input: {
    gameId: string;
    creatorId: string;
    expectedRevision: number;
    events: GameEvent[];
    state: GameState;
    now: number;
  },
): Promise<TrackedUpdateResult> {
  const result = await database
    .prepare(
      `UPDATE tracked_games
       SET events_json = ?, state_json = ?, revision = revision + 1,
           status = ?, updated_at = ?
       WHERE game_id = ? AND creator_id = ? AND revision = ?`,
    )
    .bind(
      JSON.stringify(input.events),
      stateJson(input.state),
      input.state.isOver ? 'completed' : 'active',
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
    .prepare('SELECT creator_id, revision FROM tracked_games WHERE game_id = ?')
    .bind(input.gameId)
    .first<{ creator_id: string; revision: number }>();
  if (!current) return { outcome: 'not-found' };
  if (current.creator_id !== input.creatorId) return { outcome: 'forbidden' };
  return { outcome: 'conflict' };
}
