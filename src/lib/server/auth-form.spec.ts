import { isRedirect } from '@sveltejs/kit';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { submitAuthForm } from './auth-form';
import { getSessionUser } from './session';
import { createTestDatabase } from './test-db';
import { logIn, signUp } from './users';

// As in production, where cookies must be Secure
vi.mock('$app/environment', () => ({ dev: false }));

const submit = (db: D1Database | undefined) => {
  const body = new FormData();
  body.set('username', 'Ronnie');
  body.set('password', 'maximum-break');
  const cookies = { set: vi.fn() };
  const event = {
    request: new Request('http://localhost/login', { method: 'POST', body }),
    cookies,
    locals: { db, user: null },
  } as unknown as Parameters<typeof submitAuthForm>[0];
  return { result: submitAuthForm(event, logIn), cookies };
};

describe('submitAuthForm', () => {
  const unavailable = {
    status: 503,
    data: { username: 'Ronnie', error: 'Accounts are unavailable right now, try again later' },
  };

  let db: D1Database;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({ db, dispose } = await createTestDatabase());
    await signUp(db, 'Ronnie', 'maximum-break');
  });
  afterAll(() => dispose());

  it('signs in with a session cookie and redirects home', async () => {
    const { result, cookies } = submit(db);

    await expect(result).rejects.toSatisfy(isRedirect);
    expect(cookies.set).toHaveBeenCalledOnce();
    const [name, token, options] = cookies.set.mock.calls[0];
    expect(name).toBe('__Host-session');
    expect(await getSessionUser(db, token)).toMatchObject({ username: 'Ronnie' });
    expect(options).toEqual({
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
      path: '/',
      maxAge: 30 * 24 * 60 * 60,
    });
  });

  it('explains that accounts are unavailable without a database', async () => {
    const { result, cookies } = submit(undefined);

    expect(await result).toMatchObject(unavailable);
    expect(cookies.set).not.toHaveBeenCalled();
  });

  it('does the same when the database fails, such as before migrating', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    const broken = {
      prepare: () => {
        throw new Error('no such table: users');
      },
    } as unknown as D1Database;

    expect(await submit(broken).result).toMatchObject(unavailable);
  });
});
