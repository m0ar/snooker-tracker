import { getTrustedClientAddress } from '$lib/server/auth/rate-limit';
import { listPendingGameInvitations } from '$lib/server/game/data';
import { consumeApiRateLimits, rateLimitedHeaders } from '$lib/server/security/api-rate-limit';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };
const INVITATION_LIMIT = 20;

export const GET: RequestHandler = async ({ locals, platform, getClientAddress }) => {
  if (!locals.user) {
    return json({ error: 'Sign in to view game invitations' }, { status: 401, headers });
  }
  const database = platform?.env?.HISTORY_DB;
  const trustedAddress = getTrustedClientAddress(getClientAddress);
  if (!database || !trustedAddress) {
    return json(
      { error: 'Game invitations are temporarily unavailable' },
      { status: 503, headers },
    );
  }
  try {
    // Invitation discovery shares the established 120/15m authenticated-search account/address
    // gate, avoiding a privacy-sensitive unthrottled listing surface.
    const limit = await consumeApiRateLimits(database, 'search', locals.user.id, trustedAddress);
    if (!limit.allowed) {
      return json(
        { error: 'Game invitation request limit exceeded' },
        { status: 429, headers: rateLimitedHeaders(limit.retryAfterSeconds) },
      );
    }
    const invitations = await listPendingGameInvitations(
      database,
      locals.user.id,
      INVITATION_LIMIT,
    );
    return json({ invitations }, { headers });
  } catch {
    console.warn('Game invitation listing is temporarily unavailable');
    return json(
      { error: 'Game invitations are temporarily unavailable' },
      { status: 503, headers },
    );
  }
};
