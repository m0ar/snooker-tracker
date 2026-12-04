import { isSameOriginRequest } from '$lib/server/auth/request';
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
} from '$lib/server/game/validation';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };

export const GET: RequestHandler = async ({ params, platform }) => {
  if (!isValidGameId(params.id)) {
    return json({ error: 'Invalid game ID' }, { status: 400, headers });
  }
  try {
    const game = await getStoredGame(params.id, platform?.env?.GAME_STATES);
    if (!game) return json({ error: 'Game not found' }, { status: 404, headers });
    return json(game, { headers });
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
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim() !== 'application/json') {
    return json({ error: 'Content-Type must be application/json' }, { status: 415, headers });
  }

  const game = await readBoundedGame(request);
  if (!game) return json({ error: 'Invalid or oversized game state' }, { status: 400, headers });
  if (game.gameId !== params.id) {
    return json({ error: 'Game ID does not match request path' }, { status: 400, headers });
  }

  try {
    const existing = await getStoredGame(params.id, platform?.env?.GAME_STATES);
    if (existing && isTrackedGame(existing)) {
      if (!isSameOriginRequest(request)) {
        return json({ error: 'Cross-origin request rejected' }, { status: 403, headers });
      }
      if (!locals.user)
        return json({ error: 'Sign in to update this game' }, { status: 401, headers });
      // Narrow scoring rule: only the immutable creator controls a registered-player game.
      if (locals.user.id !== existing.creatorId) {
        return json(
          { error: 'Only the game creator can update this game' },
          { status: 403, headers },
        );
      }
      if (!isTrackedGame(game) || !sameTrackedIdentity(existing, game)) {
        return json(
          { error: 'Tracked game participants cannot be changed' },
          { status: 409, headers },
        );
      }
    } else {
      // Anonymous documents remain writable for old links, but can never acquire identities.
      if (isTrackedGame(game)) {
        return json(
          { error: 'Tracked games must be created by the server' },
          { status: 409, headers },
        );
      }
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
