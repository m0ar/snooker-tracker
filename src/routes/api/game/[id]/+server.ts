import { getTrustedClientAddress } from '$lib/server/auth/rate-limit';
import { isSameOriginRequest } from '$lib/server/auth/request';
import { getTrackedGame, updateTrackedGame } from '$lib/server/game/data';
import { GameStorageUnavailableError, getStoredGame } from '$lib/server/game/storage';
import { consumeApiRateLimits, rateLimitedHeaders } from '$lib/server/security/api-rate-limit';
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

function isActiveGameReactivationLimit(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(
    'active_game_reactivation_limit',
  );
}

export const GET: RequestHandler = async ({ params, platform, locals, getClientAddress }) => {
  if (!isValidGameId(params.id)) {
    return json({ error: 'Invalid game ID' }, { status: 400, headers });
  }
  const database = platform?.env?.HISTORY_DB;
  if (!database) {
    return json({ error: 'Game storage is temporarily unavailable' }, { status: 503, headers });
  }

  try {
    const tracked = await getTrackedGame(database, params.id);
    if (tracked) return json(tracked, { headers });

    // KV keys are compatibility locators, never capabilities. Authentication plus durable account
    // and trusted-address gates make old low-entropy mnemonic IDs impractical to enumerate.
    if (!locals.user) {
      return json({ error: 'Sign in to view a legacy game' }, { status: 401, headers });
    }
    const trustedAddress = getTrustedClientAddress(getClientAddress);
    if (!trustedAddress) {
      return json({ error: 'Trusted client address is unavailable' }, { status: 503, headers });
    }
    const limit = await consumeApiRateLimits(database, 'legacy', locals.user.id, trustedAddress);
    if (!limit.allowed) {
      return json(
        { error: 'Legacy game read rate limit exceeded' },
        { status: 429, headers: rateLimitedHeaders(limit.retryAfterSeconds) },
      );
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

  const database = platform?.env?.HISTORY_DB;
  if (!database) {
    return json({ error: 'Game storage is temporarily unavailable' }, { status: 503, headers });
  }

  try {
    const existing = await getTrackedGame(database, params.id);
    if (!existing) {
      // This covers both existing KV compatibility documents and arbitrary unused keys. Public
      // endpoints cannot create or mutate KV data after the authority cutover.
      return json(
        { error: 'Legacy and untracked game writes have been retired' },
        { status: 410, headers },
      );
    }

    if (!isSameOriginRequest(request)) {
      return json({ error: 'Cross-origin request rejected' }, { status: 403, headers });
    }
    if (!locals.user)
      return json({ error: 'Sign in to update this game' }, { status: 401, headers });
    if (locals.user.id !== existing.creatorId) {
      return json({ error: 'This game cannot be updated' }, { status: 403, headers });
    }
    if (existing.opponentAcceptedAt === null) {
      return json(
        {
          error: 'The opponent must accept this invitation before scoring can begin',
          code: 'opponent_acceptance_required',
        },
        { status: 409, headers },
      );
    }

    const body = await readBoundedGame(request);
    if (!body.ok) return json({ error: body.message }, { status: body.status, headers });
    const game = body.value;
    if (game.gameId !== params.id) {
      return json({ error: 'Game ID does not match request path' }, { status: 400, headers });
    }
    if (!isTrackedGame(game) || !sameTrackedIdentity(existing, game)) {
      return json({ error: 'Tracked game metadata cannot be changed' }, { status: 409, headers });
    }

    const replayed = replayGameEvents(game.events);
    if (!replayed.ok)
      return json({ error: 'Invalid game event history' }, { status: 400, headers });
    const result = await updateTrackedGame(database, {
      gameId: params.id,
      creatorId: locals.user.id,
      expectedRevision: game.revision!,
      events: game.events,
      now: Date.now(),
    });
    switch (result.outcome) {
      case 'updated':
        return json({ success: true, revision: result.revision }, { headers });
      case 'not-found':
        return json({ error: 'Game not found' }, { status: 404, headers });
      case 'forbidden':
        return json({ error: 'This game cannot be updated' }, { status: 403, headers });
      case 'pending-acceptance':
        return json(
          {
            error: 'The opponent must accept this invitation before scoring can begin',
            code: 'opponent_acceptance_required',
          },
          { status: 409, headers },
        );
      case 'conflict':
        return json(
          { error: 'Game changed elsewhere; reload before saving again' },
          { status: 409, headers },
        );
    }
  } catch (error) {
    if (isActiveGameReactivationLimit(error)) {
      return json(
        {
          error: 'Complete another active tracked game before reopening this one',
          code: 'active_game_limit',
        },
        { status: 409, headers },
      );
    }
    if (!(error instanceof GameStorageUnavailableError)) {
      console.warn('Game save is temporarily unavailable');
    }
    return json({ error: 'Game storage is temporarily unavailable' }, { status: 503, headers });
  }
};
