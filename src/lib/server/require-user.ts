import { error, redirect } from '@sveltejs/kit';

/** For pages which are only for signed in users, and need the database */
export function requireUser({ db, user }: App.Locals) {
  if (!user) redirect(303, '/login');
  if (!db) error(503, 'Statistics are unavailable right now, try again later');
  return { db, user };
}

export async function readStats<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (err) {
    console.error('Failed to read statistics:', err);
    error(503, 'Statistics are unavailable right now, try again later');
  }
}
