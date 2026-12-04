import { findSafeUserById } from '$lib/server/auth/data';
import { getTrustedClientAddress } from '$lib/server/auth/rate-limit';
import { getCareerStatistics, getMatchupStatistics } from '$lib/server/statistics/data';
import { consumeApiRateLimits, rateLimitedHeaders } from '$lib/server/security/api-rate-limit';
import { json, type RequestHandler } from '@sveltejs/kit';

const USER_ID_MAX_LENGTH = 128;
const USER_ID_PATTERN = /^[A-Za-z0-9-]+$/;
const headers = { 'cache-control': 'no-store' };

function validOpponentId(value: string): boolean {
  return value.length > 0 && value.length <= USER_ID_MAX_LENGTH && USER_ID_PATTERN.test(value);
}

export const GET: RequestHandler = async ({ url, locals, platform, getClientAddress }) => {
  if (!locals.user) {
    return json({ error: 'Sign in to view statistics' }, { status: 401, headers });
  }

  const unknownParameter = [...url.searchParams.keys()].some((key) => key !== 'opponent');
  const opponentValues = url.searchParams.getAll('opponent');
  if (unknownParameter || opponentValues.length > 1) {
    return json({ error: 'Invalid statistics request' }, { status: 400, headers });
  }
  const opponentId = opponentValues[0];
  if (opponentId !== undefined && (!validOpponentId(opponentId) || opponentId === locals.user.id)) {
    return json({ error: 'Select a different registered opponent' }, { status: 400, headers });
  }

  const database = platform?.env?.HISTORY_DB;
  if (!database) {
    return json({ error: 'Statistics are temporarily unavailable' }, { status: 503, headers });
  }

  const trustedAddress = getTrustedClientAddress(getClientAddress);
  if (!trustedAddress) {
    return json({ error: 'Trusted client address is unavailable' }, { status: 503, headers });
  }

  try {
    const limit = await consumeApiRateLimits(
      database,
      'statistics',
      locals.user.id,
      trustedAddress,
    );
    if (!limit.allowed) {
      return json(
        { error: 'Statistics rate limit exceeded' },
        { status: 429, headers: rateLimitedHeaders(limit.retryAfterSeconds) },
      );
    }
    if (opponentId === undefined) {
      const current = await getCareerStatistics(database, locals.user);
      return json({ current }, { headers });
    }

    const opponent = await findSafeUserById(database, opponentId);
    if (!opponent) {
      return json({ error: 'Selected opponent is unavailable' }, { status: 404, headers });
    }
    return json(await getMatchupStatistics(database, locals.user, opponent), { headers });
  } catch {
    console.warn('Statistics are temporarily unavailable');
    return json({ error: 'Statistics are temporarily unavailable' }, { status: 503, headers });
  }
};
