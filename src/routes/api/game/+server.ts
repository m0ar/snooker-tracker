import { findSafeUserById } from '$lib/server/auth/data';
import { hashIdentifier } from '$lib/server/auth/crypto';
import { getTrustedClientAddress } from '$lib/server/auth/rate-limit';
import { hasExactKeys, isSameOriginRequest, readJsonObject } from '$lib/server/auth/request';
import {
  getCreationRetryAfter,
  getTrackedGameByCreationKey,
  insertTrackedGame,
  trackedGameExists,
} from '$lib/server/game/data';
import { GameStorageUnavailableError, storedGameExists } from '$lib/server/game/storage';
import { consumeCreationRequestLimit } from '$lib/server/security/creation-request-limit';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function creationError(error: unknown): 'active' | 'ip' | 'account' | null {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('active_game_limit')) return 'active';
  if (message.includes('creation_ip_rate_limit')) return 'ip';
  if (message.includes('creation_account_rate_limit')) return 'account';
  return null;
}

export const POST: RequestHandler = async ({ request, locals, platform, getClientAddress }) => {
  if (!isSameOriginRequest(request)) {
    return json({ error: 'Cross-origin request rejected' }, { status: 403, headers });
  }
  if (!locals.user) {
    return json({ error: 'Sign in to create a tracked game' }, { status: 401, headers });
  }

  const trustedAddress = getTrustedClientAddress(getClientAddress);
  if (!trustedAddress) {
    return json({ error: 'Trusted client address is unavailable' }, { status: 503, headers });
  }
  const database = platform?.env?.HISTORY_DB;
  if (!database) {
    return json({ error: 'Tracked games are temporarily unavailable' }, { status: 503, headers });
  }

  try {
    // Charge every authenticated, same-origin request with required platform state before touching
    // its body or doing any creation-dependent validation, lookup, allocation, or quota work.
    const requestLimit = await consumeCreationRequestLimit(
      database,
      locals.user.id,
      trustedAddress,
    );
    if (!requestLimit.allowed) {
      return json(
        { error: 'Tracked game creation request limit exceeded' },
        {
          status: 429,
          headers: { ...headers, 'retry-after': String(requestLimit.retryAfterSeconds) },
        },
      );
    }

    const body = await readJsonObject(request);
    if (!body.ok) return json({ error: body.message }, { status: body.status, headers });
    if (
      !hasExactKeys(body.value, ['opponentId', 'idempotencyKey']) ||
      typeof body.value.opponentId !== 'string' ||
      typeof body.value.idempotencyKey !== 'string' ||
      !UUID_V4_PATTERN.test(body.value.idempotencyKey)
    ) {
      return json({ error: 'Select a valid opponent and creation key' }, { status: 400, headers });
    }
    const opponentId = body.value.opponentId;
    const creationKey = body.value.idempotencyKey;
    if (opponentId.length < 1 || opponentId.length > 128) {
      return json({ error: 'Select a valid registered opponent' }, { status: 400, headers });
    }
    if (opponentId === locals.user.id) {
      return json({ error: 'Select a different registered opponent' }, { status: 400, headers });
    }

    const existing = await getTrackedGameByCreationKey(database, locals.user.id, creationKey);
    if (existing) {
      if (existing.opponentId !== opponentId) {
        return json(
          { error: 'This creation key was already used for a different opponent' },
          { status: 409, headers },
        );
      }
      return json({ gameId: existing.gameId, status: existing.status }, { headers });
    }

    const opponent = await findSafeUserById(database, opponentId);
    if (!opponent)
      return json({ error: 'Selected opponent is unavailable' }, { status: 404, headers });

    // The URL ID remains server-generated and high entropy. Checking legacy occupancy avoids an
    // ambiguous compatibility URL without granting KV any creation or update authority.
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

    const [creationIpHash, creationAccountHash] = await Promise.all([
      hashIdentifier(`tracked-game-creation:ip:${trustedAddress}`),
      hashIdentifier(`tracked-game-creation:account:${locals.user.id}`),
    ]);
    const now = Date.now();
    try {
      await insertTrackedGame(
        database,
        {
          gameId,
          creatorId: locals.user.id,
          participants: [
            { userId: locals.user.id, username: locals.user.username },
            { userId: opponent.id, username: opponent.username },
          ],
          creationKey,
          creationIpHash,
          creationAccountHash,
        },
        now,
      );
      return json({ gameId, status: 'active' }, { status: 201, headers });
    } catch (error) {
      // A concurrent request can win the unique creator/key insert. Always fetch the authoritative
      // winner before classifying an error; the losing retry is not duplicated or charged to the
      // successful-creation quota (its creation-request gate charge was already consumed above).
      const winner = await getTrackedGameByCreationKey(database, locals.user.id, creationKey);
      if (winner) {
        if (winner.opponentId !== opponentId) {
          return json(
            { error: 'This creation key was already used for a different opponent' },
            { status: 409, headers },
          );
        }
        return json({ gameId: winner.gameId, status: winner.status }, { headers });
      }

      const bounded = creationError(error);
      if (bounded === 'active') {
        return json(
          { error: 'Complete an active tracked game before creating another' },
          { status: 409, headers },
        );
      }
      if (bounded === 'ip' || bounded === 'account') {
        const retryAfter = await getCreationRetryAfter(
          database,
          creationIpHash,
          creationAccountHash,
          Math.floor(now / 1000),
        );
        return json(
          { error: 'Tracked game creation rate limit exceeded' },
          { status: 429, headers: { ...headers, 'retry-after': String(retryAfter) } },
        );
      }
      throw error;
    }
  } catch (error) {
    if (!(error instanceof GameStorageUnavailableError)) {
      console.warn('Tracked game creation is temporarily unavailable');
    }
    return json({ error: 'Tracked games are temporarily unavailable' }, { status: 503, headers });
  }
};
