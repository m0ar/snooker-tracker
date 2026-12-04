import type { D1Database } from '@cloudflare/workers-types';
import { hashIdentifier } from '../auth/crypto';

export const API_RATE_LIMIT_WINDOW_SECONDS = 15 * 60;
export const LEGACY_READ_LIMIT = 30;
export const USER_SEARCH_LIMIT = 120;
export const STATISTICS_READ_LIMIT = 120;

export type ApiRateResource = 'legacy' | 'search' | 'statistics';

interface RateLimitExpiryRow {
  expires_at: number | null;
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

function isExhaustedError(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(
    'api_rate_limit_exhausted',
  );
}

async function maximumExpiry(
  database: D1Database,
  resource: ApiRateResource,
  accountKeyHash: string,
  ipKeyHash: string,
  limit: number,
  nowSeconds: number,
  exhaustedOnly: boolean,
): Promise<number | null> {
  const row = await database
    .prepare(
      `SELECT MAX(expires_at) AS expires_at
       FROM api_rate_limits
       WHERE expires_at > ?
         AND (
           (scope = ? AND key_hash = ?${exhaustedOnly ? ' AND attempts >= ?' : ''})
           OR (scope = ? AND key_hash = ?${exhaustedOnly ? ' AND attempts >= ?' : ''})
         )`,
    )
    .bind(
      nowSeconds,
      `${resource}_account`,
      accountKeyHash,
      ...(exhaustedOnly ? [limit] : []),
      `${resource}_ip`,
      ipKeyHash,
      ...(exhaustedOnly ? [limit] : []),
    )
    .first<RateLimitExpiryRow>();
  return typeof row?.expires_at === 'number' ? row.expires_at : null;
}

/**
 * Makes one D1-serialized decision for both hashed dimensions. The 0006 trigger aborts before either
 * counter changes when one gate is exhausted; otherwise that same INSERT charges both, resets expired
 * windows, performs bounded cleanup, and removes its temporary attempt row.
 */
export async function consumeApiRateLimits(
  database: D1Database,
  resource: ApiRateResource,
  accountId: string,
  trustedAddress: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<ApiRateLimitResult> {
  const limit = resourceLimit(resource);
  const [accountKeyHash, ipKeyHash] = await Promise.all([
    hashIdentifier(`api-rate-limit:${resource}_account:${accountId}`),
    hashIdentifier(`api-rate-limit:${resource}_ip:${trustedAddress}`),
  ]);
  const expiresAt = nowSeconds + API_RATE_LIMIT_WINDOW_SECONDS;

  try {
    await database
      .prepare(
        `INSERT INTO api_rate_limit_attempts
           (request_id, resource, account_key_hash, ip_key_hash,
            attempted_at, expires_at, request_limit)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), resource, accountKeyHash, ipKeyHash, nowSeconds, expiresAt, limit)
      .run();
  } catch (error) {
    if (!isExhaustedError(error)) throw error;
    const exhaustedExpiry = await maximumExpiry(
      database,
      resource,
      accountKeyHash,
      ipKeyHash,
      limit,
      nowSeconds,
      true,
    );
    if (exhaustedExpiry === null) throw error;
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, exhaustedExpiry - nowSeconds),
    };
  }

  const activeExpiry = await maximumExpiry(
    database,
    resource,
    accountKeyHash,
    ipKeyHash,
    limit,
    nowSeconds,
    false,
  );
  if (activeExpiry === null) throw new Error('API rate limit charge returned no durable counters');
  return {
    allowed: true,
    retryAfterSeconds: Math.max(1, activeExpiry - nowSeconds),
  };
}

export function rateLimitedHeaders(retryAfterSeconds: number): Record<string, string> {
  return { 'cache-control': 'no-store', 'retry-after': String(retryAfterSeconds) };
}
