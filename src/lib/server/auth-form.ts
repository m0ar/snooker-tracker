import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { createSession, SESSION_COOKIE, SESSION_LIFETIME_SECONDS } from './session';
import type { AuthResult } from './users';

export const sessionCookieOptions = {
  path: '/',
  httpOnly: true,
  sameSite: 'lax',
  secure: !dev,
} as const;

/** Shared by the login and signup actions */
export async function submitAuthForm(
  { request, cookies, locals }: Pick<RequestEvent, 'request' | 'cookies' | 'locals'>,
  authenticate: (db: D1Database, username: string, password: string) => Promise<AuthResult>,
) {
  if (locals.user) redirect(303, '/');

  const data = await request.formData();
  const username = String(data.get('username') ?? '').trim();
  const password = String(data.get('password') ?? '');
  const unavailable = () =>
    fail(503, { username, error: 'Accounts are unavailable right now, try again later' });

  if (!locals.db) return unavailable();

  let token: string;
  try {
    const result = await authenticate(locals.db, username, password);
    if (!result.ok) return fail(400, { username, error: result.error });
    token = await createSession(locals.db, result.user.id);
  } catch (err) {
    console.error('Authentication failed:', err);
    return unavailable();
  }

  cookies.set(SESSION_COOKIE, token, {
    ...sessionCookieOptions,
    maxAge: SESSION_LIFETIME_SECONDS,
  });
  redirect(303, '/');
}
