import { error, json, type RequestHandler } from '@sveltejs/kit';
import { isPlayerGameId } from '$lib/game-id';
import { replayEvents } from '$lib/server/game-events';
import { getGameStore } from '$lib/server/game-store';
import { getMatch, recordResult, type Match } from '$lib/server/matches';
import type { LoadedGame, PersistedGame, User } from '$lib/types';

export const GET: RequestHandler = async ({ params, platform, locals }) => {
  const gameId = params.id!;
  const store = getGameStore(platform);
  if (!store) {
    throw error(500, 'KV binding not found');
  }

  const stored = await store.get(gameId);
  if (!stored) {
    throw error(404, 'Game not found');
  }
  const game: LoadedGame = JSON.parse(stored);

  // Never pass on names which happen to be stored, they are added below for those allowed
  delete game.players;

  const { db, user } = locals;
  if (isPlayerGameId(gameId) && db && user) {
    try {
      const match = await getMatch(db, gameId);
      if (match?.players.some((player) => player.userId === user.id)) {
        game.players = [match.players[0].name, match.players[1].name];
      }
    } catch (err) {
      // The game can still be shown, just without the names
      console.error('Failed to read players:', err);
    }
  }

  return json(game);
};

export const POST: RequestHandler = async ({ params, request, platform, locals }) => {
  const gameId = params.id!;
  const game: PersistedGame | null = await request.json().catch(() => null);
  if (game?.gameId !== gameId) {
    throw error(400, 'Game id does not match');
  }

  const store = getGameStore(platform);
  if (!store) {
    throw error(500, 'GAME_STATES binding not found');
  }

  const save = async (value: PersistedGame) => {
    try {
      await store.put(gameId, JSON.stringify(value));
    } catch (err) {
      console.error('KV operation failed:', err);
      throw error(500, 'Failed to save game state');
    }
  };

  if (!isPlayerGameId(gameId)) {
    await save(game);
    return json({ success: true });
  }

  // Cookies are sent along from other sites on the same domain, but JSON needs a preflight
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    throw error(415, 'Expected JSON');
  }
  const { db, user } = locals;
  if (!db) {
    throw error(503, 'Database unavailable');
  }
  await authorise(db, gameId, user);

  const replay = replayEvents(game.events);
  if (!replay.ok) {
    throw error(400, replay.error);
  }

  // The result first, so that it is kept even if saving the game fails
  try {
    await recordResult(db, gameId, replay.state);
  } catch (err) {
    console.error('Failed to record result:', err);
    throw error(503, 'Database unavailable');
  }
  await save({ gameId, events: replay.events });

  return json({ success: true });
};

/** Only the players of a match may change it */
async function authorise(db: D1Database, gameId: string, user: User | null) {
  let match: Match | null;
  try {
    match = await getMatch(db, gameId);
  } catch (err) {
    console.error('Failed to read match:', err);
    throw error(503, 'Database unavailable');
  }

  if (!user) throw error(401, 'Log in to save this game');
  if (!match) throw error(404, 'Match not found');
  if (!match.players.some((player) => player.userId === user.id)) {
    throw error(403, 'You are not playing in this game');
  }
}
