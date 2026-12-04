import { searchSafeUsers } from '$lib/server/auth/data';
import { USERNAME_MAX_LENGTH } from '$lib/server/auth/validation';
import { json, type RequestHandler } from '@sveltejs/kit';

const USER_SEARCH_MIN_LENGTH = 2;
const USER_SEARCH_LIMIT = 10;
const SEARCH_PATTERN = /^[A-Za-z0-9_-]+$/;
const headers = { 'cache-control': 'no-store' };

export const GET: RequestHandler = async ({ url, locals, platform }) => {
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

  try {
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
