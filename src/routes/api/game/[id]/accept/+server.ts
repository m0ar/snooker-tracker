import { isSameOriginRequest } from '$lib/server/auth/request';
import { acceptGameInvitation } from '$lib/server/game/data';
import { isValidGameId } from '$lib/server/game/validation';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };

export const POST: RequestHandler = async ({ request, params, locals, platform }) => {
  if (!isSameOriginRequest(request)) {
    return json({ error: 'Cross-origin request rejected' }, { status: 403, headers });
  }
  if (!locals.user) {
    return json({ error: 'Sign in to accept this invitation' }, { status: 401, headers });
  }
  if (!isValidGameId(params.id)) {
    return json({ error: 'Invalid game ID' }, { status: 400, headers });
  }
  const database = platform?.env?.HISTORY_DB;
  if (!database) {
    return json(
      { error: 'Game invitations are temporarily unavailable' },
      { status: 503, headers },
    );
  }

  try {
    const result = await acceptGameInvitation(database, params.id, locals.user.id, Date.now());
    switch (result.outcome) {
      case 'accepted':
        return json({ accepted: true, acceptedAt: result.acceptedAt }, { headers });
      case 'not-found':
        return json({ error: 'Game invitation not found' }, { status: 404, headers });
      case 'forbidden':
        return json({ error: 'This invitation cannot be accepted' }, { status: 403, headers });
    }
  } catch {
    console.warn('Game invitation acceptance is temporarily unavailable');
    return json(
      { error: 'Game invitations are temporarily unavailable' },
      { status: 503, headers },
    );
  }
};
