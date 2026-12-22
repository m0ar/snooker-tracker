import type { Handle } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { isPlayerGameId } from '$lib/game-id';
import { getSessionUser, SESSION_COOKIE } from '$lib/server/session';

let devDatabase: Promise<D1Database | undefined> | undefined;

// vite dev has no platform, so borrow the local database from wrangler
function getDevDatabase() {
  devDatabase ??= import('wrangler')
    .then(({ getPlatformProxy }) =>
      getPlatformProxy<{ DB: D1Database }>({ configPath: 'wrangler.dev.toml' }),
    )
    .then((proxy) => proxy.env.DB)
    .catch((err) => {
      console.error('Failed to open the local database:', err);
      return undefined;
    });
  return devDatabase;
}

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.db = dev ? await getDevDatabase() : event.platform?.env?.DB;
  event.locals.user = null;

  const token = event.cookies.get(SESSION_COOKIE);
  // Anonymous games never touch the database, and the game pages have no use for the user
  const anonymousGame =
    event.route.id === '/api/game/[id]' && !isPlayerGameId(event.params.id ?? '');
  const gamePage = event.route.id === '/game' || event.route.id?.startsWith('/game/');
  if (token && event.locals.db && !anonymousGame && !gamePage) {
    try {
      event.locals.user = await getSessionUser(event.locals.db, token);
    } catch (err) {
      // Carry on signed out, playing must work without the database
      console.error('Failed to look up session:', err);
    }
  }

  return resolve(event);
};
