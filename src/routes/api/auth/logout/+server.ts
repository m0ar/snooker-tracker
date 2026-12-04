import { dev } from '$app/environment';
import { clearSessionCookie, revokeSession, sessionCookieName } from '$lib/server/auth/sessions';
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

  const production = !dev;
  const token = cookies.get(sessionCookieName(production));
  const database = platform?.env?.HISTORY_DB;
  let revocationFailed = Boolean(token && !database);
  if (database && token) {
    try {
      await revokeSession(database, token);
    } catch {
      // Local logout still clears this browser's credential, but copied credentials remain
      // active until expiry and must not be represented to the caller as server-revoked.
      revocationFailed = true;
      console.warn('Server-side session revocation is temporarily unavailable');
    }
  }

  clearSessionCookie(cookies, production);
  if (revocationFailed) {
    return json({ error: 'Authentication service unavailable' }, { status: 503, headers });
  }
  return new Response(null, { status: 204, headers });
};
