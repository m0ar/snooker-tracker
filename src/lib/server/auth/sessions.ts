import type { D1Database } from '@cloudflare/workers-types';
import type { Cookies } from '@sveltejs/kit';
import { createSessionToken, hashSessionToken } from './crypto';
import { deleteSessionByHash, findUserBySessionHash, replaceSession } from './data';
import type { NewSessionRecord, SafeUser } from './types';

export const PRODUCTION_SESSION_COOKIE_NAME = '__Host-snooker_session';
export const DEVELOPMENT_SESSION_COOKIE_NAME = 'snooker_session_dev';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function sessionCookieName(production: boolean): string {
  return production ? PRODUCTION_SESSION_COOKIE_NAME : DEVELOPMENT_SESSION_COOKIE_NAME;
}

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
  if (!result) return null;
  if (result.expiresAt <= nowSeconds) {
    // Expiration is authoritative even when best-effort physical cleanup is unavailable.
    // The hook can therefore clear the browser credential rather than preserving it.
    try {
      await deleteSessionByHash(database, tokenHash);
    } catch {
      console.warn('Expired authentication session cleanup is temporarily unavailable');
    }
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
  production: boolean,
): void {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const maxAge = Math.max(0, Math.min(SESSION_TTL_SECONDS, session.record.expiresAt - nowSeconds));
  cookies.set(sessionCookieName(production), session.token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: production,
    maxAge,
  });
}

export function clearSessionCookie(cookies: Cookies, production: boolean): void {
  cookies.delete(sessionCookieName(production), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: production,
  });
}
