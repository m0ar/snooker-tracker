import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type {
  NewSessionRecord,
  NewUserRecord,
  PasswordRecord,
  SafeUser,
  StoredUser,
} from './types';

interface UserRow {
  id: string;
  username: string;
  normalized_username: string;
  password_hash: string;
  password_salt: string;
  password_iterations: number;
  password_algorithm: string;
  created_at: number;
  updated_at: number;
}

interface SessionUserRow extends SafeUser {
  expires_at: number;
}

function insertUserStatement(
  database: D1Database,
  user: NewUserRecord,
  password: PasswordRecord,
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO users (
        id, username, normalized_username, password_hash, password_salt,
        password_iterations, password_algorithm, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      user.id,
      user.username,
      user.normalizedUsername,
      password.passwordHash,
      password.passwordSalt,
      password.passwordIterations,
      password.passwordAlgorithm,
      user.createdAt,
      user.updatedAt,
    );
}

function expiredSessionCleanupStatement(
  database: D1Database,
  nowSeconds: number,
): D1PreparedStatement {
  return database
    .prepare(
      `DELETE FROM sessions WHERE token_hash IN (
         SELECT token_hash FROM sessions WHERE expires_at <= ?
         ORDER BY expires_at, token_hash LIMIT 100
       )`,
    )
    .bind(nowSeconds);
}

function insertSessionStatement(
  database: D1Database,
  session: NewSessionRecord,
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
       VALUES (?, ?, ?, ?)`,
    )
    .bind(session.tokenHash, session.userId, session.createdAt, session.expiresAt);
}

export async function findUserByNormalizedUsername(
  database: D1Database,
  normalizedUsername: string,
): Promise<StoredUser | null> {
  const row = await database
    .prepare(
      `SELECT id, username, normalized_username, password_hash, password_salt,
              password_iterations, password_algorithm, created_at, updated_at
       FROM users
       WHERE normalized_username = ?`,
    )
    .bind(normalizedUsername)
    .first<UserRow>();

  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    normalizedUsername: row.normalized_username,
    passwordHash: row.password_hash,
    passwordSalt: row.password_salt,
    passwordIterations: row.password_iterations,
    passwordAlgorithm: row.password_algorithm,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function findSafeUserById(
  database: D1Database,
  userId: string,
): Promise<SafeUser | null> {
  const row = await database
    .prepare('SELECT id, username FROM users WHERE id = ?')
    .bind(userId)
    .first<SafeUser>();
  return row ? { id: row.id, username: row.username } : null;
}

export async function searchSafeUsers(
  database: D1Database,
  normalizedPrefix: string,
  excludedUserId: string,
  limit: number,
): Promise<SafeUser[]> {
  const result = await database
    .prepare(
      `SELECT id, username
       FROM users
       WHERE id <> ? AND normalized_username >= ? AND normalized_username < ?
       ORDER BY normalized_username
       LIMIT ?`,
    )
    .bind(excludedUserId, normalizedPrefix, `${normalizedPrefix}\uffff`, limit)
    .all<SafeUser>();
  return (result.results ?? []).map((row) => ({ id: row.id, username: row.username }));
}

export async function createUserWithSession(
  database: D1Database,
  user: NewUserRecord,
  password: PasswordRecord,
  session: NewSessionRecord,
  previousTokenHash: string | null,
): Promise<void> {
  const statements = [
    expiredSessionCleanupStatement(database, session.createdAt),
    insertUserStatement(database, user, password),
  ];
  if (previousTokenHash) {
    statements.push(
      database.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(previousTokenHash),
    );
  }
  statements.push(insertSessionStatement(database, session));
  await database.batch(statements);
}

export async function replaceSession(
  database: D1Database,
  session: NewSessionRecord,
  previousTokenHash: string | null,
): Promise<void> {
  const statements: D1PreparedStatement[] = [
    expiredSessionCleanupStatement(database, session.createdAt),
  ];
  if (previousTokenHash) {
    statements.push(
      database.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(previousTokenHash),
    );
  }
  statements.push(insertSessionStatement(database, session));
  await database.batch(statements);
}

export async function findUserBySessionHash(
  database: D1Database,
  tokenHash: string,
): Promise<(SafeUser & { expiresAt: number }) | null> {
  const row = await database
    .prepare(
      `SELECT users.id, users.username, sessions.expires_at
       FROM sessions
       JOIN users ON users.id = sessions.user_id
       WHERE sessions.token_hash = ?`,
    )
    .bind(tokenHash)
    .first<SessionUserRow>();

  return row ? { id: row.id, username: row.username, expiresAt: row.expires_at } : null;
}

export async function deleteSessionByHash(database: D1Database, tokenHash: string): Promise<void> {
  await database.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}

export function isDuplicateUsernameError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (current instanceof Error) {
      const message = current.message.toLowerCase();
      if (
        message.includes('normalized_username') &&
        (message.includes('unique') || message.includes('constraint'))
      ) {
        return true;
      }
      current = current.cause;
    } else {
      break;
    }
  }
  return false;
}
