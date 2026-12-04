import { searchSafeUsers } from '$lib/server/auth/data';
import { getTrustedClientAddress } from '$lib/server/auth/rate-limit';
import { USERNAME_MAX_LENGTH } from '$lib/server/auth/validation';
import { consumeApiRateLimits, rateLimitedHeaders } from '$lib/server/security/api-rate-limit';
import { json, type RequestHandler } from '@sveltejs/kit';

const USER_SEARCH_MIN_LENGTH = 2;
const USER_SEARCH_LIMIT = 10;
const SEARCH_PATTERN = /^[A-Za-z0-9_-]+$/;
const headers = { 'cache-control': 'no-store' };

export const GET: RequestHandler = async ({ url, locals, platform, getClientAddress }) => {
  if (!locals.user)
    return json({ error: 'Sign in to search for players' }, { status: 401, headers });
  const query = url.searchParams.get('q')?.trim() ?? '';
  if (
    query.length < USER_SEARCH_MIN_LENGTH ||
    query.length > USERNAME_MAX_LENGTH ||
    !SEARCH_PATTERN.test(query)
  ) {
    return json(
      {
        error: `Search must be ${USER_SEARCH_MIN_LENGTH}-${USERNAME_MAX_LENGTH} username characters`,
      },
      { status: 400, headers },
    );
  }

  const database = platform?.env?.HISTORY_DB;
  if (!database) {
    return json({ error: 'Player search is temporarily unavailable' }, { status: 503, headers });
  }

  const trustedAddress = getTrustedClientAddress(getClientAddress);
  if (!trustedAddress) {
    return json({ error: 'Trusted client address is unavailable' }, { status: 503, headers });
  }

  try {
    const limit = await consumeApiRateLimits(database, 'search', locals.user.id, trustedAddress);
    if (!limit.allowed) {
      return json(
        { error: 'Player search rate limit exceeded' },
        { status: 429, headers: rateLimitedHeaders(limit.retryAfterSeconds) },
      );
    }
    const users = await searchSafeUsers(
      database,
      query.toLowerCase(),
      locals.user.id,
      USER_SEARCH_LIMIT,
    );
    return json({ users }, { headers });
  } catch {
    console.warn('Player search is temporarily unavailable');
    return json({ error: 'Player search is temporarily unavailable' }, { status: 503, headers });
  }
};
