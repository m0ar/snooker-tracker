import { isSameOriginRequest } from '$lib/server/auth/request';
import { getTrackedGame, updateTrackedGame } from '$lib/server/game/data';
import {
  GameStorageUnavailableError,
  getStoredGame,
  putStoredGame,
} from '$lib/server/game/storage';
import {
  isTrackedGame,
  isValidGameId,
  readBoundedGame,
  sameTrackedIdentity,
  sanitizeLegacyGame,
} from '$lib/server/game/validation';
import { replayGameEvents } from '$lib/state-utils';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };

export const GET: RequestHandler = async ({ params, platform }) => {
  if (!isValidGameId(params.id)) {
    return json({ error: 'Invalid game ID' }, { status: 400, headers });
  }
  try {
    const database = platform?.env?.HISTORY_DB;
    if (database) {
      const tracked = await getTrackedGame(database, params.id);
      if (tracked) return json(tracked, { headers });
    }

    const stored = await getStoredGame(params.id, platform?.env?.GAME_STATES);
    const legacy = sanitizeLegacyGame(stored, params.id);
    if (!legacy) return json({ error: 'Game not found' }, { status: 404, headers });
    return json(legacy, { headers });
  } catch (error) {
    if (!(error instanceof GameStorageUnavailableError)) {
      console.warn('Game load is temporarily unavailable');
    }
    return json({ error: 'Game storage is temporarily unavailable' }, { status: 503, headers });
  }
};

export const POST: RequestHandler = async ({ request, params, platform, locals }) => {
  if (!isValidGameId(params.id)) {
    return json({ error: 'Invalid game ID' }, { status: 400, headers });
  }

  const body = await readBoundedGame(request);
  if (!body.ok) return json({ error: body.message }, { status: body.status, headers });
  const game = body.value;
  if (game.gameId !== params.id) {
    return json({ error: 'Game ID does not match request path' }, { status: 400, headers });
  }

  try {
    const database = platform?.env?.HISTORY_DB;
    const existing = database ? await getTrackedGame(database, params.id) : null;
    if (existing) {
      if (!isSameOriginRequest(request)) {
        return json({ error: 'Cross-origin request rejected' }, { status: 403, headers });
      }
      if (!locals.user)
        return json({ error: 'Sign in to update this game' }, { status: 401, headers });
      if (locals.user.id !== existing.creatorId) {
        return json({ error: 'This game cannot be updated' }, { status: 403, headers });
      }
      if (!isTrackedGame(game) || !sameTrackedIdentity(existing, game)) {
        return json({ error: 'Tracked game metadata cannot be changed' }, { status: 409, headers });
      }

      const replayed = replayGameEvents(game.events);
      // Structural request validation already replayed the log; retain an explicit guard next to
      // the authoritative write so state is always server-derived rather than client-asserted.
      if (!replayed.ok)
        return json({ error: 'Invalid game event history' }, { status: 400, headers });
      const result = await updateTrackedGame(database!, {
        gameId: params.id,
        creatorId: locals.user.id,
        expectedRevision: game.revision!,
        events: game.events,
        state: replayed.state,
        now: Date.now(),
      });
      switch (result.outcome) {
        case 'updated':
          return json({ success: true, revision: result.revision }, { headers });
        case 'not-found':
          return json({ error: 'Game not found' }, { status: 404, headers });
        case 'forbidden':
          return json({ error: 'This game cannot be updated' }, { status: 403, headers });
        case 'conflict':
          return json(
            { error: 'Game changed elsewhere; reload before saving again' },
            { status: 409, headers },
          );
      }
    }

    // No D1 row means there is no tracked provenance. Metadata or revisions from a request (or
    // from an old/forged KV object) can never create or update an authoritative tracked game.
    if (isTrackedGame(game)) {
      return json({ error: 'Game not found' }, { status: 404, headers });
    }
    await putStoredGame(game, platform?.env?.GAME_STATES);
    return json({ success: true }, { headers });
  } catch (error) {
    if (!(error instanceof GameStorageUnavailableError)) {
      console.warn('Game save is temporarily unavailable');
    }
    return json({ error: 'Game storage is temporarily unavailable' }, { status: 503, headers });
  }
};
