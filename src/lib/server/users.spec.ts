import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from './test-db';
import { logIn, signUp } from './users';

let db: D1Database;
let dispose: () => Promise<void>;

beforeAll(async () => {
  ({ db, dispose } = await createTestDatabase());
});
beforeEach(async () => {
  await db.prepare('DELETE FROM users').run();
});
afterAll(() => dispose());

const userCount = () => db.prepare('SELECT count(*) AS n FROM users').first<number>('n');

describe('signUp', () => {
  it('stores the username as typed and no plain text password', async () => {
    const result = await signUp(db, 'Ronnie_147', 'maximum-break');

    expect(result).toMatchObject({ ok: true, user: { username: 'Ronnie_147' } });
    const row = await db.prepare('SELECT * FROM users').first();
    expect(row?.username).toBe('Ronnie_147');
    expect(JSON.stringify(row)).not.toContain('maximum-break');
  });

  it.each([
    ['ab', 'maximum-break'],
    ['a'.repeat(21), 'maximum-break'],
    ['ronnie o', 'maximum-break'],
    ['rönnie', 'maximum-break'],
    ['ronnie', 'short77'],
    ['ronnie', 'x'.repeat(129)],
  ])('rejects username %j with password %j', async (username, password) => {
    expect((await signUp(db, username, password)).ok).toBe(false);
    expect(await userCount()).toBe(0);
  });

  it('accepts the shortest and longest allowed values', async () => {
    expect((await signUp(db, 'abc', 'x'.repeat(8))).ok).toBe(true);
    expect((await signUp(db, 'a'.repeat(20), 'x'.repeat(128))).ok).toBe(true);
  });

  it('treats usernames differing only in case as taken', async () => {
    await signUp(db, 'Ronnie', 'maximum-break');

    expect(await signUp(db, 'rONNIE', 'another-password')).toEqual({
      ok: false,
      error: 'That username is taken',
    });
    expect(await userCount()).toBe(1);
  });

  it('lets only one of two simultaneous signups win', async () => {
    const results = await Promise.all([
      signUp(db, 'judd', 'maximum-break'),
      signUp(db, 'Judd', 'maximum-break'),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results).toContainEqual({ ok: false, error: 'That username is taken' });
  });
});

describe('logIn', () => {
  const wrong = { ok: false, error: 'Wrong username or password' };

  beforeEach(async () => {
    await signUp(db, 'Ronnie', 'maximum-break');
  });

  it('logs in regardless of the case of the username', async () => {
    expect(await logIn(db, 'ronnie', 'maximum-break')).toMatchObject({
      ok: true,
      user: { username: 'Ronnie' },
    });
  });

  it('gives the same error for a wrong password and an unknown user', async () => {
    expect(await logIn(db, 'Ronnie', 'minimum-break')).toEqual(wrong);
    expect(await logIn(db, 'nobody', 'maximum-break')).toEqual(wrong);
  });

  it('does the full hashing work for an unknown user', async () => {
    const deriveBits = vi.spyOn(crypto.subtle, 'deriveBits');

    await logIn(db, 'nobody', 'maximum-break');

    expect(deriveBits).toHaveBeenCalledOnce();
    expect(deriveBits.mock.calls[0][0]).toMatchObject({ name: 'PBKDF2', iterations: 100_000 });
    deriveBits.mockRestore();
  });
});
