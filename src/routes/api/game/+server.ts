import { findSafeUserById } from '$lib/server/auth/data';
import { hasExactKeys, isSameOriginRequest, readJsonObject } from '$lib/server/auth/request';
import { insertTrackedGame, trackedGameExists } from '$lib/server/game/data';
import { GameStorageUnavailableError, storedGameExists } from '$lib/server/game/storage';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };

export const POST: RequestHandler = async ({ request, locals, platform }) => {
  if (!isSameOriginRequest(request)) {
    return json({ error: 'Cross-origin request rejected' }, { status: 403, headers });
  }
  if (!locals.user) {
    return json({ error: 'Sign in to create a tracked game' }, { status: 401, headers });
  }

  const body = await readJsonObject(request);
  if (!body.ok) return json({ error: body.message }, { status: body.status, headers });
  if (!hasExactKeys(body.value, ['opponentId']) || typeof body.value.opponentId !== 'string') {
    return json({ error: 'Select a valid opponent' }, { status: 400, headers });
  }
  const opponentId = body.value.opponentId;
  if (opponentId.length < 1 || opponentId.length > 128 || opponentId === locals.user.id) {
    return json({ error: 'Select a different registered opponent' }, { status: 400, headers });
  }

  const database = platform?.env?.HISTORY_DB;
  if (!database) {
    return json({ error: 'Tracked games are temporarily unavailable' }, { status: 503, headers });
  }

  try {
    const opponent = await findSafeUserById(database, opponentId);
    if (!opponent)
      return json({ error: 'Selected opponent is unavailable' }, { status: 404, headers });

    // UUIDs are server-generated and checked against both authorities. KV can never confer
    // tracked provenance, but avoiding an existing legacy key prevents ambiguous public URLs.
    let gameId: string | undefined;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = crypto.randomUUID();
      const [inD1, inKv] = await Promise.all([
        trackedGameExists(database, candidate),
        storedGameExists(candidate, platform?.env?.GAME_STATES),
      ]);
      if (!inD1 && !inKv) {
        gameId = candidate;
        break;
      }
    }
    if (!gameId) throw new Error('Could not allocate a unique tracked game ID');

    await insertTrackedGame(
      database,
      {
        gameId,
        creatorId: locals.user.id,
        participants: [
          { userId: locals.user.id, username: locals.user.username },
          { userId: opponent.id, username: opponent.username },
        ],
      },
      Date.now(),
    );
    return json({ gameId }, { status: 201, headers });
  } catch (error) {
    if (!(error instanceof GameStorageUnavailableError)) {
      console.warn('Tracked game creation is temporarily unavailable');
    }
    return json({ error: 'Tracked games are temporarily unavailable' }, { status: 503, headers });
  }
};
