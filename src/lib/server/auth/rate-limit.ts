import type { D1Database } from '@cloudflare/workers-types';
import { hashIdentifier } from './crypto';

export const AUTH_RATE_LIMIT_WINDOW_SECONDS = 15 * 60;
export const REGISTER_IP_LIMIT = 5;
export const LOGIN_IP_LIMIT = 30;
export const LOGIN_ACCOUNT_LIMIT = 10;
const RATE_LIMIT_ROW_CAP = LOGIN_IP_LIMIT + 1;
const EXPIRED_ROW_CLEANUP_LIMIT = 100;

export type RateLimitScope = 'register_ip' | 'login_ip' | 'login_account';

interface RateLimitRow {
  attempts: number;
  expires_at: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export function getTrustedClientAddress(getClientAddress: () => string): string | null {
  try {
    const address = getClientAddress().trim();
    return address.length > 0 && address.length <= 128 ? address : null;
  } catch {
    return null;
  }
}

export async function rateLimitKeyHash(scope: RateLimitScope, identifier: string): Promise<string> {
  return hashIdentifier(`auth-rate-limit:${scope}:${identifier}`);
}

export async function consumeRateLimit(
  database: D1Database,
  scope: RateLimitScope,
  identifier: string,
  limit: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<RateLimitResult> {
  const keyHash = await rateLimitKeyHash(scope, identifier);
  const expiresAt = nowSeconds + AUTH_RATE_LIMIT_WINDOW_SECONDS;
  const row = await database
    .prepare(
      `INSERT INTO auth_rate_limits (
         scope, key_hash, attempts, window_started_at, expires_at
       ) VALUES (?, ?, 1, ?, ?)
       ON CONFLICT (scope, key_hash) DO UPDATE SET
         attempts = CASE
           WHEN auth_rate_limits.expires_at <= excluded.window_started_at THEN 1
           ELSE MIN(auth_rate_limits.attempts + 1, ?)
         END,
         window_started_at = CASE
           WHEN auth_rate_limits.expires_at <= excluded.window_started_at
             THEN excluded.window_started_at
           ELSE auth_rate_limits.window_started_at
         END,
         expires_at = CASE
           WHEN auth_rate_limits.expires_at <= excluded.window_started_at
             THEN excluded.expires_at
           ELSE auth_rate_limits.expires_at
         END
       RETURNING attempts, expires_at`,
    )
    .bind(scope, keyHash, nowSeconds, expiresAt, RATE_LIMIT_ROW_CAP)
    .first<RateLimitRow>();

  if (!row) throw new Error('Rate limit update returned no row');

  // Keep cleanup work bounded. The indexed subquery avoids an unbounded delete on an
  // authentication request while eventually removing keys that are no longer active.
  await database
    .prepare(
      `DELETE FROM auth_rate_limits
       WHERE rowid IN (
         SELECT rowid FROM auth_rate_limits
         WHERE expires_at <= ?
         ORDER BY expires_at
         LIMIT ?
       )`,
    )
    .bind(nowSeconds, EXPIRED_ROW_CLEANUP_LIMIT)
    .run();

  return {
    allowed: row.attempts <= limit,
    retryAfterSeconds: Math.max(1, row.expires_at - nowSeconds),
  };
}

export async function clearRateLimit(
  database: D1Database,
  scope: RateLimitScope,
  identifier: string,
): Promise<void> {
  const keyHash = await rateLimitKeyHash(scope, identifier);
  await database
    .prepare('DELETE FROM auth_rate_limits WHERE scope = ? AND key_hash = ?')
    .bind(scope, keyHash)
    .run();
}
