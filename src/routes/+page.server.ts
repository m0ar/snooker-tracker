import { redirect } from '@sveltejs/kit';
import { sessionCookieOptions } from '$lib/server/auth-form';
import { deleteSession, SESSION_COOKIE } from '$lib/server/session';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  return { user: locals.user };
};

export const actions: Actions = {
  logout: async ({ cookies, locals }) => {
    const token = cookies.get(SESSION_COOKIE);
    if (token && locals.db) {
      try {
        await deleteSession(locals.db, token);
      } catch (err) {
        console.error('Failed to delete session:', err);
      }
    }
    cookies.delete(SESSION_COOKIE, sessionCookieOptions);
    redirect(303, '/');
  },
};
