import { describe, expect, it, vi } from 'vitest';
import { submitAuthForm } from './auth-form';
import { logIn } from './users';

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
