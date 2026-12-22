import type { User } from '$lib/types';
import { dev } from '$app/environment';
import { toBase64Url, toHex } from './encoding';

// The prefix makes browsers refuse the cookie from subdomains and over http, which dev uses
export const SESSION_COOKIE = dev ? 'session' : '__Host-session';
export const SESSION_LIFETIME_SECONDS = 60 * 60 * 24 * 30;

// Only the hash is stored, so a leaked database does not contain usable tokens
async function hashToken(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return toHex(new Uint8Array(digest));
}

/** Returns the token to hand to the client */
export async function createSession(db: D1Database, userId: string, now = Date.now()) {
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

  await db.batch([
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?').bind(userId, now),
    db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(await hashToken(token), userId, now + SESSION_LIFETIME_SECONDS * 1000),
  ]);

  return token;
}

export async function getSessionUser(db: D1Database, token: string, now = Date.now()) {
  return db
    .prepare(
      `SELECT users.id, users.username FROM sessions
       JOIN users ON users.id = sessions.user_id
       WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
    )
    .bind(await hashToken(token), now)
    .first<User>();
}

export async function deleteSession(db: D1Database, token: string) {
  await db
    .prepare('DELETE FROM sessions WHERE token_hash = ?')
    .bind(await hashToken(token))
    .run();
}
