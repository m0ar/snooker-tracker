import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSession,
  deleteSession,
  getSessionUser,
  SESSION_COOKIE,
  SESSION_LIFETIME_SECONDS,
} from './session';
import { createTestDatabase } from './test-db';
import { signUp } from './users';
import type { User } from '$lib/types';

let db: D1Database;
let dispose: () => Promise<void>;
let user: User;

beforeAll(async () => {
  ({ db, dispose } = await createTestDatabase());
  const result = await signUp(db, 'Ronnie', 'maximum-break');
  if (!result.ok) throw new Error(result.error);
  user = result.user;
});
afterAll(() => dispose());

describe('sessions', () => {
  it('looks up the user of a token, without storing the token', async () => {
    const token = await createSession(db, user.id);

    expect(await getSessionUser(db, token)).toEqual(user);
    expect(await getSessionUser(db, 'made-up-token')).toBeNull();
    const rows = await db.prepare('SELECT * FROM sessions').all();
    expect(JSON.stringify(rows.results)).not.toContain(token);
  });

  it('uses an unprefixed cookie in dev, which runs on http', () => {
    expect(SESSION_COOKIE).toBe('session');
  });

  it('expires after 30 days', async () => {
    const now = Date.now();
    const expiry = now + SESSION_LIFETIME_SECONDS * 1000;
    const token = await createSession(db, user.id, now);

    expect(SESSION_LIFETIME_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(await getSessionUser(db, token, expiry - 1)).toEqual(user);
    expect(await getSessionUser(db, token, expiry)).toBeNull();
  });

  it('ends only the session that logs out', async () => {
    const first = await createSession(db, user.id);
    const second = await createSession(db, user.id);

    await deleteSession(db, first);

    expect(await getSessionUser(db, first)).toBeNull();
    expect(await getSessionUser(db, second)).toEqual(user);
  });
});
