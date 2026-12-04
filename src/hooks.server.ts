import { DEV as dev } from 'esm-env';
import { clearSessionCookie, resolveSession, sessionCookieName } from '$lib/server/auth/sessions';
import type { Handle } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.user = null;
  const token = event.cookies.get(sessionCookieName(!dev));
  const database = event.platform?.env?.HISTORY_DB;

  // Local adapter rendering and tests do not have Cloudflare bindings. In that
  // case (or during a transient D1 failure), keep public pages available and
  // treat the request as anonymous without destroying a potentially valid token.
  if (token && database) {
    try {
      event.locals.user = await resolveSession(database, token);
      if (!event.locals.user) clearSessionCookie(event.cookies, !dev);
    } catch {
      console.warn('Authentication session lookup is temporarily unavailable');
    }
  }

  return resolve(event);
};
