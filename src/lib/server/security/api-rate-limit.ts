import type { D1Database } from '@cloudflare/workers-types';
import { hashIdentifier } from '../auth/crypto';

export const API_RATE_LIMIT_WINDOW_SECONDS = 15 * 60;
export const LEGACY_READ_LIMIT = 30;
export const USER_SEARCH_LIMIT = 120;
export const STATISTICS_READ_LIMIT = 120;
const RATE_LIMIT_ROW_CAP = 121;
const EXPIRED_ROW_CLEANUP_LIMIT = 100;

export type ApiRateResource = 'legacy' | 'search' | 'statistics';
type ApiRateScope = `${ApiRateResource}_${'ip' | 'account'}`;

interface RateLimitRow {
  attempts: number;
  expires_at: number;
}

export interface ApiRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

function resourceLimit(resource: ApiRateResource): number {
  switch (resource) {
    case 'legacy':
      return LEGACY_READ_LIMIT;
    case 'search':
      return USER_SEARCH_LIMIT;
    case 'statistics':
      return STATISTICS_READ_LIMIT;
  }
}

async function consume(
  database: D1Database,
  scope: ApiRateScope,
  identifier: string,
  limit: number,
  nowSeconds: number,
): Promise<ApiRateLimitResult> {
  const keyHash = await hashIdentifier(`api-rate-limit:${scope}:${identifier}`);
  const expiresAt = nowSeconds + API_RATE_LIMIT_WINDOW_SECONDS;
  const row = await database
    .prepare(
      `INSERT INTO api_rate_limits
         (scope, key_hash, attempts, window_started_at, expires_at)
       VALUES (?, ?, 1, ?, ?)
       ON CONFLICT (scope, key_hash) DO UPDATE SET
         attempts = CASE
           WHEN api_rate_limits.expires_at <= excluded.window_started_at THEN 1
           ELSE MIN(api_rate_limits.attempts + 1, ?)
         END,
         window_started_at = CASE
           WHEN api_rate_limits.expires_at <= excluded.window_started_at
             THEN excluded.window_started_at
           ELSE api_rate_limits.window_started_at
         END,
         expires_at = CASE
           WHEN api_rate_limits.expires_at <= excluded.window_started_at
             THEN excluded.expires_at
           ELSE api_rate_limits.expires_at
         END
       RETURNING attempts, expires_at`,
    )
    .bind(scope, keyHash, nowSeconds, expiresAt, RATE_LIMIT_ROW_CAP)
    .first<RateLimitRow>();
  if (!row) throw new Error('API rate limit update returned no row');
  return {
    allowed: row.attempts <= limit,
    retryAfterSeconds: Math.max(1, row.expires_at - nowSeconds),
  };
}

/** Both durable gates are consumed; raw account IDs and client addresses are never persisted. */
export async function consumeApiRateLimits(
  database: D1Database,
  resource: ApiRateResource,
  accountId: string,
  trustedAddress: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<ApiRateLimitResult> {
  const limit = resourceLimit(resource);
  const [account, ip] = await Promise.all([
    consume(database, `${resource}_account`, accountId, limit, nowSeconds),
    consume(database, `${resource}_ip`, trustedAddress, limit, nowSeconds),
  ]);

  await database
    .prepare(
      `DELETE FROM api_rate_limits
       WHERE rowid IN (
         SELECT rowid FROM api_rate_limits
         WHERE expires_at <= ? ORDER BY expires_at LIMIT ?
       )`,
    )
    .bind(nowSeconds, EXPIRED_ROW_CLEANUP_LIMIT)
    .run();

  return {
    allowed: account.allowed && ip.allowed,
    retryAfterSeconds: Math.max(account.retryAfterSeconds, ip.retryAfterSeconds),
  };
}

export function rateLimitedHeaders(retryAfterSeconds: number): Record<string, string> {
  return { 'cache-control': 'no-store', 'retry-after': String(retryAfterSeconds) };
}
