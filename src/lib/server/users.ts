import type { User } from '$lib/types';
import { DUMMY_HASH, hashPassword, verifyPassword } from './password';

const USERNAME_PATTERN = /^[A-Za-z0-9_-]{3,20}$/;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 128;

export type AuthResult = { ok: true; user: User } | { ok: false; error: string };

const failure = (error: string): AuthResult => ({ ok: false, error });

export async function signUp(
  db: D1Database,
  username: string,
  password: string,
): Promise<AuthResult> {
  if (!USERNAME_PATTERN.test(username)) {
    return failure('Username must be 3-20 letters, digits, _ or -');
  }
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    return failure(`Password must be ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters`);
  }

  const user = { id: crypto.randomUUID(), username };
  try {
    await db
      .prepare(
        'INSERT INTO users (id, username, username_key, password_hash, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(user.id, username, username.toLowerCase(), await hashPassword(password), Date.now())
      .run();
  } catch (err) {
    // Left to the constraint, so that two simultaneous signups can't both succeed
    if (String(err).includes('UNIQUE constraint failed: users.username_key')) {
      return failure('That username is taken');
    }
    throw err;
  }

  return { ok: true, user };
}

export async function findUserByUsername(db: D1Database, username: string) {
  return db
    .prepare('SELECT id, username FROM users WHERE username_key = ?')
    .bind(username.toLowerCase())
    .first<User>();
}

export async function logIn(
  db: D1Database,
  username: string,
  password: string,
): Promise<AuthResult> {
  const row = await db
    .prepare('SELECT id, username, password_hash FROM users WHERE username_key = ?')
    .bind(username.toLowerCase())
    .first<User & { password_hash: string }>();

  // Hash even for unknown users, so that timing does not reveal which usernames exist
  const valid =
    password.length <= PASSWORD_MAX_LENGTH &&
    (await verifyPassword(password, row?.password_hash ?? DUMMY_HASH));

  if (!row || !valid) return failure('Wrong username or password');
  return { ok: true, user: { id: row.id, username: row.username } };
}
