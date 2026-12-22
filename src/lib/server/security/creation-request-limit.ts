import type { D1Database } from '@cloudflare/workers-types';
import { hashIdentifier } from '../auth/crypto';

export const CREATION_REQUEST_LIMIT = 60;
export const CREATION_REQUEST_WINDOW_SECONDS = 15 * 60;

export interface CreationRequestLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

function isExhaustedError(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(
    'tracked_game_request_limit_exhausted',
  );
}

async function maximumExpiry(
  database: D1Database,
  accountHash: string,
  ipHash: string,
  nowSeconds: number,
  exhaustedOnly: boolean,
): Promise<number | null> {
  const row = await database
    .prepare(
      `SELECT MAX(expires_at) AS expires_at
       FROM tracked_game_request_limits
       WHERE expires_at > ? AND (
         (scope = 'account' AND key_hash = ?${exhaustedOnly ? ' AND attempts >= 60' : ''})
         OR (scope = 'ip' AND key_hash = ?${exhaustedOnly ? ' AND attempts >= 60' : ''})
       )`,
    )
    .bind(nowSeconds, accountHash, ipHash)
    .first<{ expires_at: number | null }>();
  return typeof row?.expires_at === 'number' ? row.expires_at : null;
}

/**
 * Atomically charges both request dimensions before any creation-dependent lookup or allocation.
 * A rejected charge changes neither dimension and the trigger never retains attempt rows.
 */
export async function consumeCreationRequestLimit(
  database: D1Database,
  accountId: string,
  trustedAddress: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<CreationRequestLimitResult> {
  const [accountHash, ipHash] = await Promise.all([
    hashIdentifier(`tracked-game-request:account:${accountId}`),
    hashIdentifier(`tracked-game-request:ip:${trustedAddress}`),
  ]);
  const expiresAt = nowSeconds + CREATION_REQUEST_WINDOW_SECONDS;
  try {
    await database
      .prepare(
        `INSERT INTO tracked_game_request_attempts
           (request_id, account_key_hash, ip_key_hash, attempted_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), accountHash, ipHash, nowSeconds, expiresAt)
      .run();
  } catch (error) {
    if (!isExhaustedError(error)) throw error;
    const expiry = await maximumExpiry(database, accountHash, ipHash, nowSeconds, true);
    if (expiry === null) throw error;
    return { allowed: false, retryAfterSeconds: Math.max(1, expiry - nowSeconds) };
  }

  const expiry = await maximumExpiry(database, accountHash, ipHash, nowSeconds, false);
  if (expiry === null)
    throw new Error('Creation request limit charge returned no durable counters');
  return { allowed: true, retryAfterSeconds: Math.max(1, expiry - nowSeconds) };
}
