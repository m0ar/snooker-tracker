import { dev } from '$app/environment';
import { clearSessionCookie, revokeSession, SESSION_COOKIE_NAME } from '$lib/server/auth/sessions';
import { hasExactKeys, isSameOriginRequest, readJsonObject } from '$lib/server/auth/request';
import { json, type RequestHandler } from '@sveltejs/kit';

const headers = { 'cache-control': 'no-store' };

export const POST: RequestHandler = async ({ request, platform, cookies }) => {
  if (!isSameOriginRequest(request)) {
    return json({ error: 'Cross-origin request rejected' }, { status: 403, headers });
  }

  const body = await readJsonObject(request);
  if (!body.ok) return json({ error: body.message }, { status: body.status, headers });
  if (!hasExactKeys(body.value, [])) {
    return json({ error: 'Logout body must be an empty object' }, { status: 400, headers });
  }

  const token = cookies.get(SESSION_COOKIE_NAME);
  const database = platform?.env?.HISTORY_DB;
  if (database && token) {
    try {
      await revokeSession(database, token);
    } catch {
      // Clearing the browser credential is still a successful local logout.
      console.warn('Server-side session revocation is temporarily unavailable');
    }
  }

  clearSessionCookie(cookies, !dev);
  return new Response(null, { status: 204, headers });
};
