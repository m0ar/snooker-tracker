import type { D1Database } from '@cloudflare/workers-types';
import type { Cookies } from '@sveltejs/kit';
import { createSessionToken, hashSessionToken } from './crypto';
import { deleteSessionByHash, findUserBySessionHash, replaceSession } from './data';
import type { NewSessionRecord, SafeUser } from './types';

export const SESSION_COOKIE_NAME = 'snooker_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface PreparedSession {
  token: string;
  record: NewSessionRecord;
}

export async function prepareSession(
  userId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<PreparedSession> {
  const token = createSessionToken();
  return {
    token,
    record: {
      tokenHash: await hashSessionToken(token),
      userId,
      createdAt: nowSeconds,
      expiresAt: nowSeconds + SESSION_TTL_SECONDS,
    },
  };
}

export async function hashPresentedSessionToken(token: string | undefined): Promise<string | null> {
  if (!token || !SESSION_TOKEN_PATTERN.test(token)) return null;
  return hashSessionToken(token);
}

export async function rotateSession(
  database: D1Database,
  userId: string,
  previousToken: string | undefined,
): Promise<PreparedSession> {
  const [session, previousTokenHash] = await Promise.all([
    prepareSession(userId),
    hashPresentedSessionToken(previousToken),
  ]);
  await replaceSession(database, session.record, previousTokenHash);
  return session;
}

export async function resolveSession(
  database: D1Database,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<SafeUser | null> {
  const tokenHash = await hashPresentedSessionToken(token);
  if (!tokenHash) return null;

  const result = await findUserBySessionHash(database, tokenHash);
  if (!result || result.expiresAt <= nowSeconds) {
    await deleteSessionByHash(database, tokenHash);
    return null;
  }

  return { id: result.id, username: result.username };
}

export async function revokeSession(
  database: D1Database,
  token: string | undefined,
): Promise<void> {
  const tokenHash = await hashPresentedSessionToken(token);
  if (tokenHash) await deleteSessionByHash(database, tokenHash);
}

export function setSessionCookie(
  cookies: Cookies,
  session: PreparedSession,
  secure: boolean,
): void {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const maxAge = Math.max(0, Math.min(SESSION_TTL_SECONDS, session.record.expiresAt - nowSeconds));
  cookies.set(SESSION_COOKIE_NAME, session.token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure,
    maxAge,
  });
}

export function clearSessionCookie(cookies: Cookies, secure: boolean): void {
  cookies.delete(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure,
  });
}
